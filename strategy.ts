import {
  BPS,
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type Curve,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface StrategyConfig {
  /** Lookback window (in slots) for computing the recent local price high. */
  highWindowSlots: number;
  /** Number of most recent trades tracked for short-term buy-flow confirmation. */
  flowTrades: number;
  /** Minimum buy count among the last `flowTrades` trades. */
  minRecentBuys: number;
  /** Minimum net SOL flow (lamports) over the last `flowTrades` trades. */
  minRecentNetSol: bigint;

  /** Core tier (high-liquidity organic dips). */
  coreMinRealSol: bigint;
  coreMinBuyers: number;
  coreDdMin: number;
  coreDdMax: number;
  coreMaxStake: bigint;
  /** Cap Core stake at this share (bps) of the curve's real SOL reserve to bound price impact. */
  coreStakeReserveBps: bigint;
  /** Skip Core entry if the coin already suffered a dip >= this fraction at mid-liquidity. */
  corePriorDipLimit: number;
  coreAddBand: number;
  coreTp: number;
  coreSl: number;
  coreMaxHoldSlots: number;

  /** Secondary tier (mid-liquidity dips for broad coin coverage & guardrail safety). */
  secMinRealSol: bigint;
  secMinBuyers: number;
  secDdMin: number;
  secDdMax: number;
  secStake: bigint;
  secMaxOpen: number;
  secTp: number;
  secSl: number;
  secMaxHoldSlots: number;

  /** Execution and risk controls. */
  minBuyLamports: bigint;
  buySlippageBps: number;
  sellSlippageBps: number;
  cooldownSlots: number;
  maxEntriesPerMint: number;
  maxTotalExposure: bigint;
  exitOnDevSell: boolean;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  highWindowSlots: 1500,
  flowTrades: 5,
  minRecentBuys: 3,
  minRecentNetSol: 0n,

  coreMinRealSol: 26n * LAMPORTS_PER_SOL,
  coreMinBuyers: 40,
  coreDdMin: 0.14,
  coreDdMax: 0.34,
  coreMaxStake: 1_000_000_000n, // 1.0 SOL max per position
  coreStakeReserveBps: 100n, // 1.0% of real SOL reserve (single clean tranche, minimal self-impact)
  corePriorDipLimit: 1.0,
  coreAddBand: 0.06,
  coreTp: 0.24,
  coreSl: 0.12,
  coreMaxHoldSlots: 550,

  secMinRealSol: 4n * LAMPORTS_PER_SOL,
  secMinBuyers: 15,
  secDdMin: 0.14,
  secDdMax: 0.32,
  secStake: 13_000_000n, // 0.013 SOL (comfortably above 0.01 SOL guardrail)
  secMaxOpen: 2,
  secTp: 0.20,
  secSl: 0.10,
  secMaxHoldSlots: 320,

  minBuyLamports: 12_000_000n, // 0.012 SOL
  buySlippageBps: 500,
  sellSlippageBps: 10_000,
  cooldownSlots: 250,
  maxEntriesPerMint: 1,
  maxTotalExposure: 5_000_000_000n, // 5.0 SOL max concurrent exposure
  exitOnDevSell: true,
};

interface PricePoint {
  slot: number;
  price: number;
}

interface FlowTick {
  isBuy: boolean;
  sol: bigint;
}

interface MintBook {
  creator: Pubkey | null;
  createdSlot: number | null;
  feeBps: bigint;
  buyers: Set<Pubkey>;
  /** Monotonic-trimmed rolling window of (slot, price). */
  highs: PricePoint[];
  recent: FlowTick[];
  cooldownUntilSlot: number;
  entriesCount: number;
  lastTradeIsBuy: boolean;
  /** True if the coin already had a deep dip at mid-liquidity before reaching Core liquidity. */
  hadPriorMidDip: boolean;
}

type Tier = 'core' | 'secondary';

interface ActivePosition {
  tier: Tier;
  entrySlot: number;
  entryPrice: number;
  targetStake: bigint;
  committed: bigint;
  pendingBuys: Map<string, bigint>;
  pendingSellId: string | null;
  devSoldWhileHeld: boolean;
}

function marginalPrice(c: Curve): number {
  if (c.virtual_token_reserves <= 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Exact net SOL received (after curve fee and tx fee) if selling `tokens` now. */
function estimateLiquidationLamports(
  c: Curve,
  tokens: bigint,
  feeBps: bigint,
  txFee: bigint,
): bigint {
  if (tokens <= 0n || c.virtual_token_reserves <= 0n) return 0n;
  let gross = (tokens * c.virtual_quote_reserves) / (c.virtual_token_reserves + tokens);
  if (gross > c.real_quote_reserves) gross = c.real_quote_reserves;
  const curveFee = (gross * feeBps + (BPS - 1n)) / BPS;
  const net = gross - curveFee - txFee;
  return net > 0n ? net : 0n;
}

export function createStrategy(cfg: StrategyConfig = DEFAULT_CONFIG): Bot {
  const books = new Map<Pubkey, MintBook>();
  const active = new Map<Pubkey, ActivePosition>();
  let fallbackFeeBps = 125n;

  function getBook(mint: Pubkey): MintBook {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        creator: null,
        createdSlot: null,
        feeBps: fallbackFeeBps,
        buyers: new Set<Pubkey>(),
        highs: [],
        recent: [],
        cooldownUntilSlot: -1,
        entriesCount: 0,
        lastTradeIsBuy: false,
        hadPriorMidDip: false,
      };
      books.set(mint, b);
    }
    return b;
  }

  function pushHigh(b: MintBook, slot: number, price: number): void {
    const cutoff = slot - cfg.highWindowSlots;
    // Drop expired points from the front
    let drop = 0;
    while (drop < b.highs.length && b.highs[drop]!.slot < cutoff) drop++;
    if (drop > 0) b.highs.splice(0, drop);
    // Maintain decreasing monotonic deque so b.highs[0].price is always window max
    while (b.highs.length > 0 && b.highs[b.highs.length - 1]!.price <= price) {
      b.highs.pop();
    }
    b.highs.push({ slot, price });
  }

  function windowHigh(b: MintBook, slot: number): number {
    const cutoff = slot - cfg.highWindowSlots;
    let drop = 0;
    while (drop < b.highs.length && b.highs[drop]!.slot < cutoff) drop++;
    if (drop > 0) b.highs.splice(0, drop);
    return b.highs.length > 0 ? b.highs[0]!.price : 0;
  }

  function totalActiveExposure(state: BotState): bigint {
    let total = 0n;
    for (const [mint, h] of state.positions) total += h.cost_lamports;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') total += BigInt(p.order.quote_lamports);
    }
    return total;
  }

  function countOpenTier(tier: Tier): number {
    let n = 0;
    for (const pos of active.values()) {
      if (pos.tier === tier) n++;
    }
    return n;
  }

  return {
    onHello(state: BotState) {
      fallbackFeeBps =
        BigInt(state.hello.fees.protocol_bps_fallback) +
        BigInt(state.hello.fees.creator_bps_fallback);
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const txFee = state.txFeeLamports();
      const maxOrders = state.hello.caps.max_orders_per_batch;

      // 1. Reconcile fills into active position tracking
      for (const f of batch.fills) {
        const pos = active.get(f.mint);
        if (pos === undefined) continue;
        if (f.side === 'buy') {
          const sentAmt = pos.pendingBuys.get(f.client_id);
          if (sentAmt !== undefined) {
            pos.pendingBuys.delete(f.client_id);
            if (f.status !== 'filled') {
              pos.committed -= sentAmt;
              if (pos.committed < 0n) pos.committed = 0n;
            }
          }
        } else if (f.side === 'sell') {
          if (pos.pendingSellId === f.client_id) {
            pos.pendingSellId = null;
          }
          if (f.status === 'filled') {
            const h = state.positions.get(f.mint);
            if (h === undefined || h.token_amount === 0n) {
              const b = books.get(f.mint);
              if (b !== undefined) {
                b.cooldownUntilSlot = slot + cfg.cooldownSlots;
              }
              active.delete(f.mint);
            }
          }
        }
      }

      // Clean up any active entry whose position is gone and has no pending buys
      for (const [mint, pos] of active) {
        const h = state.positions.get(mint);
        if ((h === undefined || h.token_amount === 0n) && pos.pendingBuys.size === 0) {
          active.delete(mint);
        }
      }

      // 2. Fold batch events into per-mint books
      const touchedMints = new Set<Pubkey>();
      for (const e of batch.events) {
        touchedMints.add(e.mint);
        const b = getBook(e.mint);
        if (e.event === 'CreateEvent') {
          b.creator = e.creator;
          b.createdSlot = e.slot;
          const cbps = BigInt(e.creator_fee_bps);
          b.feeBps = BigInt(state.hello.fees.protocol_bps_fallback) + cbps;
        } else if (e.event === 'TradeEvent') {
          const p =
            BigInt(e.virtual_token_reserves) > 0n
              ? Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves))
              : 0;
          if (p > 0) {
            pushHigh(b, e.slot, p);
            const rqNow = BigInt(e.real_quote_reserves);
            if (rqNow >= cfg.secMinRealSol && rqNow < cfg.coreMinRealSol) {
              const hiNow = b.highs.length > 0 ? b.highs[0]!.price : 0;
              if (hiNow > 0 && 1 - p / hiNow >= cfg.corePriorDipLimit) {
                b.hadPriorMidDip = true;
              }
            }
          }
          const sol = BigInt(e.quote_amount);
          b.recent.push({ isBuy: e.is_buy, sol });
          if (b.recent.length > cfg.flowTrades) b.recent.shift();
          b.lastTradeIsBuy = e.is_buy;
          b.feeBps = BigInt(e.fee_basis_points) + BigInt(e.creator_fee_basis_points);
          if (e.is_buy) {
            b.buyers.add(e.user);
          } else if (b.creator !== null && e.user === b.creator) {
            const pos = active.get(e.mint);
            if (pos !== undefined) pos.devSoldWhileHeld = true;
          }
        } else if (e.event === 'CompleteEvent') {
          active.delete(e.mint);
        }
      }

      const orders: OrderInput[] = [];
      let freeCash = state.freeCashLamports();
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = totalActiveExposure(state);

      // 3. Evaluate exits first (always prioritize risk management)
      for (const [mint, pos] of active) {
        if (orders.length >= maxOrders) break;
        if (pos.pendingSellId !== null) continue;
        const holding = state.positions.get(mint);
        if (holding === undefined || holding.token_amount <= 0n) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const b = getBook(mint);

        const liq = estimateLiquidationLamports(curve, holding.token_amount, b.feeBps, txFee);
        const cost = holding.cost_lamports;
        const ret = cost > 0n ? Number(liq - cost) / Number(cost) : 0;
        const held = slot - pos.entrySlot;

        const tp = pos.tier === 'core' ? cfg.coreTp : cfg.secTp;
        const sl = pos.tier === 'core' ? cfg.coreSl : cfg.secSl;
        const maxHold = pos.tier === 'core' ? cfg.coreMaxHoldSlots : cfg.secMaxHoldSlots;

        const shouldExit =
          ret >= tp ||
          ret <= -sl ||
          held >= maxHold ||
          (cfg.exitOnDevSell && pos.devSoldWhileHeld);

        if (shouldExit && freeCash >= txFee) {
          const cid = state.clientId();
          orders.push({
            side: 'sell',
            client_id: cid,
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: cfg.sellSlippageBps,
          });
          pos.pendingSellId = cid;
          freeCash -= txFee;
        }
      }

      // 4. Scale into existing Core positions on consecutive slots (within entry band)
      for (const [mint, pos] of active) {
        if (orders.length >= maxOrders) break;
        if (pos.tier !== 'core') continue;
        if (pos.pendingSellId !== null || pos.devSoldWhileHeld) continue;
        if (pos.committed >= pos.targetStake) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;

        const p = marginalPrice(curve);
        if (p <= 0 || pos.entryPrice <= 0) continue;
        const relMove = Math.abs(p / pos.entryPrice - 1);
        if (relMove > cfg.coreAddBand) continue;

        const b = getBook(mint);
        if (!b.lastTradeIsBuy) continue;

        const cap = state.maxBuyLamports(mint);
        const rem = pos.targetStake - pos.committed;
        const maxExp = cfg.maxTotalExposure - exposure;
        let amt = cap < rem ? cap : rem;
        if (amt > maxExp) amt = maxExp;
        if (amt < cfg.minBuyLamports || freeCash < amt + txFee) continue;

        const cid = state.clientId();
        orders.push({
          side: 'buy',
          client_id: cid,
          mint,
          quote_lamports: amt,
          max_slippage_bps: cfg.buySlippageBps,
        });
        pos.pendingBuys.set(cid, amt);
        pos.committed += amt;
        freeCash -= amt + txFee;
        exposure += amt;
      }

      // 5. Scan newly touched mints for fresh dip-reversion entries
      if (openSlots > 0 && orders.length < maxOrders) {
        let secOpen = countOpenTier('secondary');

        for (const mint of touchedMints) {
          if (openSlots <= 0 || orders.length >= maxOrders) break;
          if (active.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const b = books.get(mint);
          if (b === undefined) continue;
          if (slot < b.cooldownUntilSlot) continue;
          if (b.entriesCount >= cfg.maxEntriesPerMint) continue;
          if (!b.lastTradeIsBuy) continue;
          if (b.recent.length < cfg.minRecentBuys) continue;

          let recentBuys = 0;
          let recentNet = 0n;
          for (const t of b.recent) {
            if (t.isBuy) {
              recentBuys++;
              recentNet += t.sol;
            } else {
              recentNet -= t.sol;
            }
          }
          if (recentBuys < cfg.minRecentBuys || recentNet < cfg.minRecentNetSol) continue;

          const p = marginalPrice(curve);
          const hi = windowHigh(b, slot);
          if (p <= 0 || hi <= 0) continue;
          const dd = 1 - p / hi;

          const rq = curve.real_quote_reserves;
          let tier: Tier | null = null;
          let targetStake = 0n;

          if (
            rq >= cfg.coreMinRealSol &&
            !b.hadPriorMidDip &&
            b.buyers.size >= cfg.coreMinBuyers &&
            dd >= cfg.coreDdMin &&
            dd <= cfg.coreDdMax
          ) {
            tier = 'core';
            const reserveCapStake = (rq * cfg.coreStakeReserveBps) / BPS;
            targetStake = reserveCapStake < cfg.coreMaxStake ? reserveCapStake : cfg.coreMaxStake;
          } else if (
            rq >= cfg.secMinRealSol &&
            rq < cfg.coreMinRealSol &&
            secOpen < cfg.secMaxOpen &&
            b.buyers.size >= cfg.secMinBuyers &&
            dd >= cfg.secDdMin &&
            dd <= cfg.secDdMax
          ) {
            tier = 'secondary';
            targetStake = cfg.secStake;
          }

          if (tier === null) continue;

          const cap = state.maxBuyLamports(mint);
          const maxExp = cfg.maxTotalExposure - exposure;
          let amt = cap < targetStake ? cap : targetStake;
          if (amt > maxExp) amt = maxExp;
          if (amt < cfg.minBuyLamports || freeCash < amt + txFee) continue;

          const cid = state.clientId();
          orders.push({
            side: 'buy',
            client_id: cid,
            mint,
            quote_lamports: amt,
            max_slippage_bps: cfg.buySlippageBps,
          });
          const pendingBuys = new Map<string, bigint>();
          pendingBuys.set(cid, amt);
          active.set(mint, {
            tier,
            entrySlot: slot,
            entryPrice: p,
            targetStake,
            committed: amt,
            pendingBuys,
            pendingSellId: null,
            devSoldWhileHeld: false,
          });
          b.entriesCount += 1;
          freeCash -= amt + txFee;
          exposure += amt;
          openSlots -= 1;
          if (tier === 'secondary') secOpen += 1;
        }
      }

      return orders;
    },
  };
}
