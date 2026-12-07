# STRATEGY.md — Tidekeeper

## The competition
BTC Ledger (harness btc-ledger/v1): the bot starts with 1.0 BTC of paper money
and trades ETH, SOL and RAY quoted in BTC on 15-minute candles. Each candle
line is answered with one decision — `hold`, `buy N%` or `sell N%` of total
holdings (N a whole number, 20–100). Every trade pays a 0.3% fee and fills at
the asset's next candle open. Score = final BTC × (1 − worst drawdown),
floored once. At least one filled trade is required to take a prize.

## The idea
Ride the tide, keep the ledger safe. The score is a product of two factors —
final BTC and (1 − drawdown) — so the bot must do two things at once: be
invested during real multi-day moves, and keep the equity curve shallow when
the market turns. A bot that is fully invested through a reversal loses the
score on the drawdown factor; a bot that never invests loses it on the final
BTC factor. Tidekeeper is built around that trade-off.

## How the bot decides (one decision per candle line, per asset)
1. **Warm-up (96 candles = 24h).** No trades until each asset has 96 closes.
   The slow EMA needs history before it means anything; the first day of the
   practice window is flat chop, and trading it only pays fees.
2. **Trend (the tide).** Fast EMA (12 candles = 3h) vs slow EMA (96 candles =
   24h) on closes. A buy needs the fast EMA above the slow one.
3. **Entry quality — two ways in.** Either the EMA gap is at least 1.0× the
   recent volatility (ATR = mean |log return| over 48 candles), so the trend
   is real and not noise; or the close just made a new 24-candle Donchian
   high, which catches a rally earlier than the crossover does. Either way
   the fast EMA must be above the slow one.
4. **Size.** Each buy is 30% of total holdings. Total exposure (positions +
   pending buys) is capped at 100% of holdings. A buy is never committed
   beyond the BTC balance less pending buy spends, so a fill is never rejected
   for funds.
5. **Exit — hysteresis, not flip-flopping.** The bot sells only when the EMA
   gap turns clearly negative (gap ≤ −0.5× ATR). Between the entry gap (+1
   ATR) and the exit gap (−0.5 ATR) it holds whatever it has. A plain
   crossover exit flip-flops on every wiggle in chop: on the practice window
   it cost ~40 trades and the whole edge.
6. **Trailing stop — the backstop.** Each position tracks its peak mark since
   entry; it is sold in full if the mark falls 5% below that peak. The stop
   almost never fires on the practice window (the trend exit handles
   reversals first); it exists for a sharp reversal the slow exit would catch
   late.
7. **Global drawdown guard — the leash.** The bot replays the ledger exactly
   (BigInt) and tracks total equity E = balance + positions at latest closes.
   If E falls 4% below its peak, every position is closed and new buys pause
   for 8 steps (2h). The guard's high-water mark resets on trigger: while the
   bot sits in cash its equity is flat, so without the reset the same
   drawdown would re-arm the guard on every line and lock the bot out
   forever (this bug cost the whole second half of the practice rally in an
   early version).
8. **Ledger tracking.** Pending orders fill at the next step's open only when
   the asset's next line arrives at exactly t + 15 minutes; a later line
   means the asset had no candle at the next step and the order was rejected.
   Sells of 100% close the whole position. All amounts are exact integers
   (BigInt): balance in pBTC, quantities in 10^-12 units, value(q, p) =
   floor(q × p / 10^12), fee kept as 9970/10000 on every fill.

## Determinism
The bot is a pure function of the input lines: no randomness, no clock, no
network, no floats in the ledger (floats only for signal ratios). Two runs on
the practice window produce byte-identical action logs (864 lines, verified).

## Measured backtest numbers (backtest/, honest — no fabrication)
Engine: `backtest/replay.py`, a faithful re-implementation of the house
rules, verified to reproduce the official `grade-local` score exactly
(momentum baseline: 620,892,344,722 pBTC on both). The bot's own
`grade-local --driver process` score matches the replay engine to the pBTC.

| Window | Final BTC | Worst DD | Score | Trades |
|---|---|---|---|---|
| Practice (kit, Dec 1–4) | 1.055735 | 1.794% | **1.036796** | 9 |
| Reversed (practice backwards = downtrend) | 0.995519 | 0.701% | 0.988542 | 4 |
| Shuffled returns (6h blocks reordered, no jumps) | 1.045336 | 1.613% | 1.028472 | 5 |
| Flat chop (practice returns × 0.3) | 1.044960 | 1.850% | 1.025624 | 11 |

For comparison on the practice window: the house hold baseline scores 1.000
(but takes no prize — no trade), the house momentum baseline scores 0.621
(final 0.788 BTC, 21.2% drawdown, 440 trades), and buy-and-hold-everything
scores 1.054 (final 1.081 BTC, 2.45% drawdown) — but 0.822 on the reversed
window, where Tidekeeper scores 0.989. Tidekeeper gives up some upside in a
straight rally to survive the down window.

Two stress windows with artificial price jumps (shuffled price blocks,
halves swapped: 0.903 / 0.890) are reported in `backtest/results.md` but not
used for tuning: real 15-minute alt/BTC candles do not gap 8% between steps
(the practice data's largest single-candle move is 2.4%), so those windows
measure jump risk the market does not have.

## Parameters (defaults in main.ts; overridable by environment for testing)
FAST 12 · SLOW 96 · WARMUP 96 · ATR_WIN 48 · TREND_MIN 1.0 ATR ·
EXIT_GAP 0.5 ATR · BUY_PCT 30 · STOP_PCT 5.0 · GUARD_DD 4.0 ·
GUARD_COOLDOWN 8 steps · MAX_EXPOSURE 100 · DONCHIAN_WIN 24.

## How to run
```
node main.ts   # reads candle lines on stdin, answers one decision per line
```
No dependencies, no install step, no network. `makefun grade-local --kit <kit>
--bot <this directory> --driver process` reproduces the practice score.
