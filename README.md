# Pump Sharpest 6h — Proven-Demand Sprint Bot

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/nimonandang15/pump-sharpest-6h-20261214/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/nimonandang15/pump-sharpest-6h-20261214/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for the make.fun pump.fun replay sprint
(`pumpfun-replay/v2`, 10 SOL paper capital, 6-hour final window). It never
snipes a fresh create. Instead it watches each newborn coin's tape and only
pays up once real demand has already shown itself.

## Entry rules (all must hold)

- Coin age between 100 and 200 slots since its `CreateEvent`
- At least 10 trade prints and at least 5 distinct buyers
- Price at least 2.2x the opening curve price (virtual-reserve ratio);
  the bar relaxes to 1.8x if fewer than 20 coins have filled after
  40,000 slots, so the breadth guardrail is still met
- Net inflow at least 0.5 SOL, sellers at most half of gross flow
- Creator bought at most 1 SOL and has never sold
- Real SOL reserve at most 100 SOL
- Ticket 0.3 SOL, capped by the harness 1%-of-real-reserve order limit,
  skipped when the cap would make it smaller than 0.05 SOL
- Candidates ranked by runup, then net inflow, then buyer count;
  at most five open positions, one entry per coin, and no new risk if
  the marked bankroll ever falls below 5.5 SOL

## Exit rules (first one that fires)

- Take profit at 3.0x cost (+200%)
- Trailing fade: once a holding peaks at 1.8x or better, sell if it
  falls back to 60% of that peak while still above 1.05x
- Stop loss at 0.4x cost (-60%)
- Maximum hold 450 slots
- Tape silent for 120 slots

## Dev-window grade (local, kit `grade-local`)

- Net PnL: **+1.150008335 SOL** on 10 SOL paper capital (+11.50%)
- 46 distinct mints, 46 round trips, 89 fills, win rate 47.8%
- Max drawdown: 8.59%
- Guardrails met: at least 20 round trips of 0.01 SOL or more,
  drawdown well under the 50% cap, net PnL above holding cash
- At double fees the dev net PnL is still +0.880510876 SOL

## Layout

- `main.ts` — the bot (Node 22 TypeScript, no dependencies)
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte-identical
- `LICENSE` — MIT

Paper money only: every fill is simulated by the house replay scorer,
nothing trades for real.
