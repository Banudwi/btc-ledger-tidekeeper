# Backtest results — Tidekeeper (measured, not claimed)

Engine: `replay.py` — a faithful re-implementation of the house btc-ledger/v1
rules (exact-integer ledger, fills at next-step opens, 0.3% fee, equity curve,
worst drawdown, score = floor(F × e_w / peak_w)).

**Engine validation.** The engine reproduces the official `grade-local`
score exactly on the house baselines (practice window):
- hold: engine 1.000000 = grade-local 1,000,000,000,000 pBTC, 0 trades.
- momentum (TS and Python twins agree): engine score 0.620892, final
  0.787967 BTC, maxDD 21.203%, 440 trades = grade-local 620,892,344,722 pBTC,
  final 787,967,223,127 pBTC, drawdown 212,032 millionths, 440 trades.

The bot's own `grade-local --driver process` run matches the engine to the
pBTC: score 1,036,796,162,712 pBTC, final 1,055,734,766,252 pBTC, drawdown
17,938 millionths, 9 trades (ETH 1, SOL 5, RAY 3), 0 rejected, bar met, two
executions with byte-identical action logs (L1 regrade reproduced byte for
byte).

## Practice window (kit dataset, Dec 1–4 2026, 288 steps × 3 assets)

| Bot | Final BTC | Worst DD | Score | Trades |
|---|---|---|---|---|
| Tidekeeper (this entry) | 1.055735 | 1.794% | **1.036796** | 9 |
| House hold baseline | 1.000000 | 0.000% | 1.000000 | 0 (no prize: no trade) |
| House momentum baseline | 0.787967 | 21.203% | 0.620892 | 440 |
| Buy-and-hold 33% each | 1.080864 | 2.451% | 1.054376 | 3 |
| Buy-and-hold + 3% stop | 1.005868 | 2.386% | 0.981871 | 5 |
| One 20% trade, then hold | 1.017715 | 0.390% | 1.013743 | 1 |

## Stress windows (same engine, same bot, no re-tuning)

| Window | What it is | Final BTC | Worst DD | Score | Trades |
|---|---|---|---|---|---|
| Reversed | Practice played backwards (a −9% downtrend) | 0.995519 | 0.701% | 0.988542 | 4 |
| Shuffled returns | 6h blocks of log-returns reordered per asset (trend broken, prices continuous) | 1.045336 | 1.613% | 1.028472 | 5 |
| Flat chop | Practice log-returns × 0.3 (same directions, a third of the size) | 1.044960 | 1.850% | 1.025624 | 11 |

## Jump windows (reported, NOT used for tuning)

| Window | Final BTC | Worst DD | Score | Trades |
|---|---|---|---|---|
| Shuffled blocks (prices) | 0.985798 | 8.427% | 0.902723 | 11 |
| Halves swapped | 0.967362 | 8.039% | 0.889595 | 7 |

Both concatenate price blocks from different parts of the window, so the
price jumps ~8% between two adjacent steps. Real 15-minute alt/BTC candles
do not gap like that (the practice data's largest single-candle move is
2.4%), so these windows measure jump risk the market does not have. They
are kept here for honesty, not hidden.

## What the practice data itself says (analyse.py)
- ETH +9.51%, SOL +7.08%, RAY +9.86% vs BTC over the window; the first half
  is flat (+0.10% / −0.95% / +1.14%), the second half is the rally.
- Volatility per 15m candle: ETH 0.308%, SOL 0.366%, RAY 0.456% — one candle
  of noise ≈ the 0.3% fee.
- 1-lag return autocorrelation: ETH −0.129, SOL −0.164, RAY +0.076
  (slightly mean-reverting at 15 minutes; single-candle momentum is
  anti-predictive — that is why the house momentum baseline scores 0.62).
- Cross-asset correlations: ETH–SOL +0.783, ETH–RAY +0.487, SOL–RAY +0.602.

## Tuning history (what was tried, what was learned)
- EMA crossover without hysteresis: ~40 trades on practice, score 0.95 —
  the fast EMA flip-flops in chop and each flip costs 0.6% in fees.
- Tight trailing stop (1.2%): exits on noise; score 0.95. Wide stop (5%)
  never fires on practice — the trend exit handles reversals first.
- Drawdown guard at 2% with no high-water reset: locked the bot out for the
  whole second half (equity flat in cash can never regain its peak). Fix:
  reset the peak on trigger. Guard at 4% + 8-step cooldown is the measured
  sweet spot.
- Warm-up 48 vs 96 candles: 96 wins (practice 1.032 vs 1.011) — early EMA
  values are noise.
- Donchian 24-candle breakout entry: +0.004 on practice (1.033 → 1.037),
  same worst stress — kept.
- The final parameters sit on a plateau, not a spike: neighbouring settings
  (TREND_MIN 0.5–1.0, EXIT_GAP 0.5–1.0, STOP 5–100, SLOW 72–96) all score
  1.00–1.037 on practice with worst fair stress 0.95–0.99.

## Reproduce
```
python3 backtest/replay.py node main.ts
python3 backtest/replay.py --window reversed node main.ts
python3 backtest/replay.py --window shuffled-returns node main.ts
python3 backtest/replay.py --window flat-chop node main.ts
```
