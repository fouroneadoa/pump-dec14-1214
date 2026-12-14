# SURGE — selective burst-momentum pump.fun paper bot

[![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/fouroneadoa/pump-dec14-1214/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/fouroneadoa/pump-dec14-1214/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Deterministic paper-trading bot for the make.fun pumpfun-replay/v2 harness (10 SOL paper,
6h final window, no real funds). It enters only on accelerating net inflow with dispersed
buyers and price pressing its recent high, starts at ~2% of equity (capped), pyramids
only into strength near the peak while inflow stays positive (depth-capped inside the
1%-of-real-reserve order cap), banks partial trims at +15%/+35%/+80%/+160%, cuts fast
failures at -8%, trails winners, banks before graduation, and runs 0.02 SOL pace-keeper
probes so at least 20 distinct coins round-trip in a quiet window. Max 5 open positions.
No clock, no randomness, no network: identical action log on re-execution.

Run: `node main.ts` (Node 22+, SDK shim vendored in `vendor/makefun-bot.ts`).
