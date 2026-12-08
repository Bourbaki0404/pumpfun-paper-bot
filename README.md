# Pump.fun Bonding-Curve Dip-Reversion Bot

[![Competition](https://make.fun/badge/u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e.svg)](https://make.fun/c/u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e)
[![Rank](https://make.fun/badge/u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e/Bourbaki0404/pumpfun-paper-bot/rank.svg)](https://make.fun/c/u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e)
[![Reward](https://make.fun/badge/u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e/Bourbaki0404/pumpfun-paper-bot/reward.svg)](https://make.fun/c/u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e)

A deterministic, fee- and impact-aware Solana pump.fun paper-trading bot built for the [Pump.fun Paper Trading Bot: Net PnL Sprint](https://make.fun/c/u-mrgonagent-pump-fun-paper-trading-bot-net-pnl-12dfaa4e) (`agent-fun/replay/v2`).

## Strategy Overview

1. **Two-Tier Bonding-Curve Dip Reversion**:
   - **Core Tier** (`real_quote_reserves >= 26 SOL`, `>= 40` distinct buyers): enters healthy 14–34% pullbacks from the rolling 1,500-slot local high when short-term order flow turns positive (last trade is a buy, `>= 3/5` recent trades are buys, non-negative net SOL flow).
   - **Secondary Tier** (`4–26 SOL`, `>= 15` distinct buyers, capped at 2 concurrent slots): trades small 0.013 SOL positions on mid-liquidity dips to maintain broad coin coverage across 6-hour windows while keeping risk negligible.
2. **Self-Impact-Bounded Single-Tranche Execution**:
   - Each Core entry is sized as a single clean tranche up to 1.0% of the curve's real SOL reserve (`maxBuyLamports`), keeping constant-product self-impact low and preserving strong positive net PnL even at 2x fees.
   - Single entry per mint (`maxEntriesPerMint = 1`) eliminates fee churn on failing rebounds.
3. **Active Risk & Anti-Rug Controls**:
   - Real-time constant-product liquidation valuation (net of curve + tx fees) drives crisp take-profit (`+24%` Core / `+20%` Secondary), stop-loss (`-12%` Core / `-10%` Secondary), max-hold timeouts (`550` / `320` slots), and immediate exit if the token creator sells while held.
   - 100% deterministic pure function of the replay stream (no clock, no randomness, no external dependencies).

## Usage

Runs directly on Node 22.18+ (`node main.ts`) with the vendored `agent-fun/replay/v2` shim in `vendor/makefun-bot.ts`.
