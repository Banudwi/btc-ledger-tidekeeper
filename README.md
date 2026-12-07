# Tidekeeper — Trade the Tide, Keep the Most BTC

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Banudwi/btc-ledger-tidekeeper/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Banudwi/btc-ledger-tidekeeper/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/Node-22%2B-green)](https://nodejs.org)

A trading bot for the make.fun **BTC Ledger** bounty
(`u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`): it starts with
1.0 BTC of paper money and trades ETH, SOL and RAY quoted in BTC on
15-minute candles. The score is **final BTC × (1 − worst drawdown)** — so the
bot must ride real multi-day moves *and* keep the equity curve shallow.

**Tidekeeper** does both: it buys only when the tide is with it (fast EMA
above slow EMA with a gap that beats volatility, or a fresh 24-candle high),
holds through chop with a hysteresis exit instead of flip-flopping, and keeps
a 5% trailing stop plus a global drawdown guard on a leash. See
[STRATEGY.md](STRATEGY.md) for the full decision rules.

## Measured backtest numbers

| Window | Final BTC | Worst drawdown | Score | Trades |
|---|---|---|---|---|
| Practice (kit, Dec 1–4 2026) | 1.055735 | 1.794% | **1.036796** | 9 |
| Reversed (practice backwards = downtrend) | 0.995519 | 0.701% | 0.988542 | 4 |
| Shuffled returns (6h blocks reordered) | 1.045336 | 1.613% | 1.028472 | 5 |
| Flat chop (practice returns × 0.3) | 1.044960 | 1.850% | 1.025624 | 11 |

For comparison on the practice window: the house momentum baseline scores
0.621 and buy-and-hold-everything scores 1.054 — but 0.822 on the reversed
window, where Tidekeeper scores 0.989. The official `grade-local` run
reproduces the practice score exactly (1,036,796,162,712 pBTC).

## How to run

```
node main.ts
```

Reads candle lines on stdin (one JSON object per line:
`{"asset":"ETH","t":...,"open":"...","high":"...","low":"...","close":"...","volume":"0"}`)
and answers one decision per line (`{"action":"hold"}` or
`{"action":"buy","pct":30}` / `{"action":"sell","pct":100}`), then exits at
end of input. No dependencies, no install step, no network. The grader runs
`node /bot/main.ts` with this directory mounted at `/bot`.

## Reproduce the backtest

```
# practice window, faithful replay engine (backtest/replay.py)
python3 backtest/replay.py node main.ts

# official kit grading (from the kit directory)
node cli/makefun.mjs grade-local --kit . --bot <this directory> --driver process
```

`backtest/` holds the replay engine (verified to reproduce the official
`grade-local` score exactly on the house baselines), the data analysis, and
`results.md` with the full measured numbers.

## Files

- `main.ts` — the bot (single file, no imports, erasable TypeScript).
- `STRATEGY.md` — how the bot decides.
- `backtest/` — replay engine, analysis, measured results.
- `LICENSE` — MIT.
