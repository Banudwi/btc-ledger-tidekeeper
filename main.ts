// Tidekeeper — a BTC Ledger bot (agent-fun/btc-ledger/v1).
//
// The idea, in one line: ride the tide, keep the ledger safe.
//   - Long only when the tide is with us: fast EMA (12 candles = 3h) above
//     slow EMA (96 candles = 24h), and the gap is at least TREND_MIN x the
//     recent volatility (ATR) — or the close just made a new 24-candle
//     Donchian high, which catches a rally earlier than the crossover does.
//   - Hysteresis on the exit: the bot sells only when the gap turns clearly
//     negative (gap <= -EXIT_GAP x ATR). Between the entry and exit gaps it
//     holds, instead of flip-flopping on every crossover in chop.
//   - Every position carries a 5% trailing stop from its own peak mark, a
//     backstop for a sharp reversal the slow exit would catch late.
//   - A global drawdown guard watches total equity: if equity falls GUARD_DD
//     below its peak, every position is closed and new buys pause for a
//     cooldown. The guard's high-water mark resets on trigger, so a flat
//     cash equity can never re-arm it forever. The score is final BTC x
//     (1 - worst drawdown), so defending the (1 - D) factor is half the game.
//   - No trades during the 96-candle warm-up: the slow EMA needs history
//     before it means anything.
//
// The protocol, one JSON object per line each way, nothing else on either stream:
//   - In: {"asset":"ETH","t":<close ms>,"open":"...","high":"...","low":"...",
//          "close":"...","volume":"0"} — prices are decimal integer strings in
//          pBTC (10^-12 BTC) per whole unit. One line per asset per 15-minute
//          step, in the order ETH, SOL, RAY.
//   - Out: exactly one decision per input line, for that line's asset:
//          {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//          (N a whole number 20 to 100). Any other answer counts as a hold.
//   - Read lines until end of input, then exit.
//
// What the bot keeps of the rules, exactly as the replay needs:
//   - An order decided on an asset's line fills at the open of that asset's
//     next candle, the next step (t + 15 minutes). So when the asset's next
//     line closes at exactly t + 15 minutes the order filled; when the next
//     line is later (no candle at the next step) the order was rejected and
//     nothing changed. An order on the last step never fills.
//   - The ledger is replayed exactly in BigInt: balance in pBTC, quantities in
//     10^-12 units, value(q, p) = floor(q * p / 10^12), 0.3% fee kept as
//     9970/10000 on every fill. A buy is never committed beyond
//     balance - pending spends, so a fill is never rejected for funds.
//   - Total holdings E = balance + every position at its latest close. Buys
//     are sized as a percent of E, sells of 100% close the whole position.
//   - Deterministic: a pure function of the input lines. No randomness, no
//     clock, no network, no floats in the ledger (floats only for signal
//     ratios, which are deterministic). Two runs give identical decisions.
//
// Laid out like the house baselines: the grader runs `node /bot/main.ts` with
// this directory mounted at /bot. One file, no import, erasable TypeScript
// (node 22 runs it as it is). Lines are split on "\n" alone; every line read
// is answered, an empty one or one it cannot read with a hold.
// Parameters are overridable by environment for backtesting only; the defaults
// below are the tuned values (see STRATEGY.md for the measured numbers).

const STEP_MS = 15 * 60_000;
const START_PBTC = 1_000_000_000_000n;
const FEE_KEEP = 9_970n; // keep 9970/10000: the 0.3% fee on every fill
const SCALE = 1_000_000_000_000n;

function envNum(name: string, dflt: number): number {
  const v = process.env[name];
  if (v === undefined) return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

const FAST_SPAN = envNum('LEDGER_FAST', 12); // fast EMA, candles (3h)
const SLOW_SPAN = envNum('LEDGER_SLOW', 96); // slow EMA, candles (24h)
const WARMUP = Math.max(2, Math.floor(envNum('LEDGER_WARMUP', SLOW_SPAN))); // closes before trading
const ATR_WIN = Math.max(2, Math.floor(envNum('LEDGER_ATR_WIN', 48))); // candles
const TREND_MIN = envNum('LEDGER_TREND_MIN', 1.0); // entry needs gap >= this x ATR
const EXIT_GAP = envNum('LEDGER_EXIT_GAP', 0.5); // trend exit needs gap <= -this x ATR
const BUY_PCT = Math.floor(envNum('LEDGER_BUY_PCT', 30)); // % of total holdings
const STOP_PCT = envNum('LEDGER_STOP_PCT', 5.0); // trailing stop, % below peak mark
const GUARD_DD = envNum('LEDGER_GUARD_DD', 4.0); // global drawdown trigger, %
const GUARD_COOLDOWN = Math.floor(envNum('LEDGER_GUARD_COOLDOWN', 8)); // steps
const MAX_EXPOSURE = envNum('LEDGER_MAX_EXPOSURE', 100); // % of E, incl. pending buys
const DONCHIAN_WIN = Math.floor(envNum('LEDGER_DONCHIAN_WIN', 24)); // 0 = off; else buy on a new N-candle high

const HOLD = '{"action":"hold"}\n';
const DEBUG = process.env['LEDGER_DEBUG'] === '1';
function dbg(msg: string): void {
  if (DEBUG) process.stderr.write(msg + '\n');
}

/** One asset's view: signal state, position, and the order decided on its last line. */
interface AssetView {
  count: number; // closes seen
  emaFast: number; // on closes, as floats
  emaSlow: number;
  prevClose: number; // float, previous close
  absRets: number[]; // |log returns|, rolling window for ATR
  atr: number; // mean |log return| over ATR_WIN, fraction
  closes: bigint[]; // recent closes, for the Donchian breakout (rolling window)
  qty: bigint; // position, 1e-12 units
  peakMark: bigint; // highest close seen since the position opened (pBTC)
  pending: { side: 'buy' | 'sell'; t: number; spend: bigint; amount: bigint } | null;
}

const views = new Map<string, AssetView>();
let balance: bigint = START_PBTC;
const latestClose = new Map<string, bigint>();
let peakEquity: bigint = START_PBTC;
let guardCooldown = 0; // steps left with no new buys
let lastStepT = -1;

/** Total holdings E: balance + every position at its latest close. */
function totalHoldings(): bigint {
  let e: bigint = balance;
  for (const [asset, v] of views) {
    const c = latestClose.get(asset);
    if (v.qty > 0n && c !== undefined) e += (v.qty * c) / SCALE;
  }
  return e;
}

/** Pending buy spends across all assets (BTC already committed, not yet filled). */
function pendingBuys(): bigint {
  let s = 0n;
  for (const w of views.values()) if (w.pending !== null && w.pending.side === 'buy') s += w.pending.spend;
  return s;
}

/** Committed BTC: pending buy spends + current position values. */
function committed(): bigint {
  let c: bigint = pendingBuys();
  for (const [asset, v] of views) {
    const lc = latestClose.get(asset);
    if (v.qty > 0n && lc !== undefined) c += (v.qty * lc) / SCALE;
  }
  return c;
}

function getView(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = {
      count: 0, emaFast: 0, emaSlow: 0, prevClose: 0,
      absRets: [], atr: 0, closes: [], qty: 0n, peakMark: 0n, pending: null,
    };
    views.set(asset, v);
  }
  return v;
}

/**
 * Apply the pending order for this asset, if it filled at this candle's open:
 * the order filled only when this line is exactly one step after the decision.
 * A later line means the asset had no candle at the next step: rejected.
 */
function applyPending(v: AssetView, t: number, open: bigint): void {
  if (v.pending === null) return;
  const p = v.pending;
  v.pending = null;
  if (t !== p.t + STEP_MS) return; // rejected: no candle at the next step
  if (p.side === 'buy') {
    if (p.spend > balance) return; // rejected: insufficient funds (never happens: guarded at decide)
    const qty = ((p.spend * FEE_KEEP) / 10_000n * SCALE) / open;
    if (qty <= 0n) return; // rejected: zero quantity
    balance -= p.spend;
    v.qty += qty;
    v.peakMark = open; // mark starts at the fill price
  } else {
    if (v.qty <= 0n) return; // rejected: no position
    const qty = p.amount < v.qty ? p.amount : v.qty;
    balance += ((qty * open) / SCALE * FEE_KEEP) / 10_000n;
    v.qty -= qty;
    if (v.qty === 0n) v.peakMark = 0n;
  }
}

/**
 * The decision for one candle line. Prices are exact BigInt; signals are
 * floats derived from them (deterministic). A line it cannot read is hold.
 */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) ||
      typeof open !== 'string' || typeof close !== 'string' ||
      !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  const tN = t as number;
  const openB = BigInt(open as string);
  const closeB = BigInt(close as string);
  if (openB <= 0n || closeB <= 0n) return HOLD;

  // New step (t moved): the global cooldown ticks down once per step.
  if (lastStepT !== -1 && tN !== lastStepT && guardCooldown > 0) guardCooldown -= 1;
  if (tN !== lastStepT) lastStepT = tN;

  const v = getView(asset as string);
  applyPending(v, tN, openB);
  latestClose.set(asset as string, closeB);

  // --- signals: EMAs and ATR on closes (floats) ---
  const closeF = Number(closeB);
  const alphaFast = 2 / (FAST_SPAN + 1);
  const alphaSlow = 2 / (SLOW_SPAN + 1);
  if (v.count === 0) {
    v.emaFast = closeF;
    v.emaSlow = closeF;
    v.prevClose = closeF;
  } else {
    const lr = Math.log(closeF / v.prevClose);
    v.absRets.push(Math.abs(lr));
    if (v.absRets.length > ATR_WIN) v.absRets.shift();
    let s = 0;
    for (const r of v.absRets) s += r;
    v.atr = s / v.absRets.length;
    v.emaFast = alphaFast * closeF + (1 - alphaFast) * v.emaFast;
    v.emaSlow = alphaSlow * closeF + (1 - alphaSlow) * v.emaSlow;
    v.prevClose = closeF;
  }
  v.count += 1;
  if (DONCHIAN_WIN > 0) {
    v.closes.push(closeB);
    if (v.closes.length > DONCHIAN_WIN) v.closes.shift();
  }

  // Track the position's peak mark and the equity peak (for the guard).
  if (v.qty > 0n && closeB > v.peakMark) v.peakMark = closeB;
  const equity = totalHoldings();
  if (equity > peakEquity) peakEquity = equity;

  // --- global drawdown guard: close everything, pause new buys ---
  // peakEquity is positive by construction (starts at 1 BTC, never below).
  // On trigger the high-water mark RESETS to current equity: while the bot
  // sits in cash its equity is flat, so without the reset the same drawdown
  // would re-arm the guard on every line and lock the bot out forever.
  if (peakEquity > 0n) {
    const ddPct = Number(((peakEquity - equity) * 10_000n) / peakEquity) / 100;
    if (ddPct >= GUARD_DD && guardCooldown === 0) {
      guardCooldown = GUARD_COOLDOWN;
      peakEquity = equity; // new high-water mark: the next guard needs a fresh drop
    }
  }
  if (guardCooldown > 0 && v.qty > 0n) {
    // Guard is on: exit this asset now (sell 100% closes the whole position).
    const amount = (equity * SCALE) / closeB;
    v.pending = { side: 'sell', t: tN, spend: 0n, amount };
    return '{"action":"sell","pct":100}\n';
  }

  // Warm-up: EMAs need WARMUP closes before any trade on this asset.
  if (v.count < WARMUP) return HOLD;

  const gapPct = ((v.emaFast - v.emaSlow) / v.emaSlow) * 100; // % fast above slow
  const atrPct = v.atr * 100;
  dbg(`${tN} ${asset} close=${closeB} emaF=${v.emaFast.toFixed(0)} emaS=${v.emaSlow.toFixed(0)} gap=${gapPct.toFixed(3)}% atr=${atrPct.toFixed(3)}% qty=${v.qty} eq=${equity} peakEq=${peakEquity} guard=${guardCooldown}`);

  // --- exit: trend turned (with hysteresis: the exit gap is negative, so the
  // bot holds through the dead band instead of flip-flopping in chop), or the
  // trailing stop tripped ---
  if (v.qty > 0n) {
    const stopMark = (v.peakMark * BigInt(Math.round((100 - STOP_PCT) * 100))) / 10_000n;
    if (gapPct <= -EXIT_GAP * atrPct || closeB <= stopMark) {
      const amount = (equity * SCALE) / closeB; // 100% of holdings in units (capped at the position)
      v.pending = { side: 'sell', t: tN, spend: 0n, amount };
      return '{"action":"sell","pct":100}\n';
    }
    return HOLD;
  }

  // --- entry: tide with us, gap meaningful vs volatility, room to invest ---
  // Two ways in: the EMA gap is wide enough, or (when enabled) the close just
  // made a new Donchian high — a breakout catches a rally earlier than the
  // crossover does. Either way the fast EMA must be above the slow one.
  if (v.pending !== null) return HOLD;
  if (guardCooldown > 0) return HOLD;
  if (v.emaFast <= v.emaSlow) return HOLD;
  let breakout = false;
  if (DONCHIAN_WIN > 0 && v.closes.length >= DONCHIAN_WIN) {
    let hi = 0n;
    for (let i = 0; i < v.closes.length - 1; i += 1) if (v.closes[i] > hi) hi = v.closes[i];
    breakout = closeB > hi;
  }
  if (gapPct < TREND_MIN * atrPct && !breakout) return HOLD;
  const spend = (equity * BigInt(BUY_PCT)) / 100n;
  if (spend <= 0n) return HOLD;
  if (committed() + spend > (equity * BigInt(Math.round(MAX_EXPOSURE))) / 100n) return HOLD;
  if (spend > balance - pendingBuys()) return HOLD;
  v.pending = { side: 'buy', t: tN, spend, amount: 0n };
  return `{"action":"buy","pct":${BUY_PCT}}\n`;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and
 * a last line with no newline is yielded too. Each is answered before the
 * next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  const answer = decide(line);
  if (DEBUG && answer !== HOLD) process.stderr.write(`DECIDE ${line} -> ${answer.trim()}\n`);
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(answer)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
