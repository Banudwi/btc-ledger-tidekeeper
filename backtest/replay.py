"""Faithful replay engine for btc-ledger/v1, per RULES.txt / competition.yaml.

Exact-integer ledger. Feeds candle lines to a bot subprocess (lockstep protocol),
applies fills at next-step opens, computes the equity curve, worst drawdown,
final BTC and score = floor(F * e_w / peak_w).

Usage: python3 replay.py <bot_cmd...>  (bot_cmd is run as a subprocess)
   e.g. python3 replay.py node main.ts
   or   python3 replay.py --data <windows.json> node main.ts
Windows: --practice (kit practice window, default), --synth <kind> for stress windows.
"""
import gzip, json, math, subprocess, sys, argparse

K = "/home/hatch/workspace/makefun-btc-ledger/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit/dataset/candles"
ASSETS = ["ETH", "SOL", "RAY"]
STEP_MS = 15 * 60_000
START_PBTC = 1_000_000_000_000
FEE_NUM = 9970  # 0.3% fee: keep 9970/10000


def load_practice():
    """Return list of steps: each {t, asset: {open, high, low, close}} in pBTC ints.
    BTC-quoted: asset USD / BTC USD * 1e12, floored (matches harness integer strings)."""
    def load(name):
        rows = []
        with gzip.open(f"{K}/{name}.ndjson.gz", "rt") as f:
            for line in f:
                rows.append(json.loads(line))
        return rows
    data = {a: load(a) for a in ASSETS}
    btc = load("BTC")
    steps = []
    for i, b in enumerate(btc):
        step = {"t": b["t"]}
        for a in ASSETS:
            r = data[a][i]
            assert r["t"] == b["t"]
            step[a] = {
                "open": int(r["o"]) * 10**12 // int(b["o"]),
                "high": int(r["h"]) * 10**12 // int(b["l"]),
                "low": int(r["l"]) * 10**12 // int(b["h"]),
                "close": int(r["c"]) * 10**12 // int(b["c"]),
            }
        steps.append(step)
    return steps


def value(qty, price):
    return qty * price // 10**12


class Engine:
    def __init__(self, steps):
        self.steps = steps
        self.balance = START_PBTC
        self.pos = {a: 0 for a in ASSETS}          # qty in 1e-12 units
        self.latest_close = {a: None for a in ASSETS}
        self.pending = []  # orders decided, in decision order
        self.equity = [START_PBTC]
        self.trades = 0
        self.rejected = []

    def total_holdings(self):
        e = self.balance
        for a in ASSETS:
            if self.pos[a] and self.latest_close[a] is not None:
                e += value(self.pos[a], self.latest_close[a])
        return e

    def apply_fills(self, step):
        """Fills for pending orders happen at this step's opens, in decision order."""
        for order in self.pending:
            a = order["asset"]
            candle = step.get(a)
            if candle is None:
                self.rejected.append((a, "no_candle"))
                continue
            op = candle["open"]
            if order["side"] == "buy":
                spend = order["spend"]
                if spend > self.balance:
                    self.rejected.append((a, "insufficient_btc"))
                    continue
                qty = (spend * FEE_NUM // 10000) * 10**12 // op
                if qty <= 0:
                    self.rejected.append((a, "zero_qty"))
                    continue
                self.balance -= spend
                self.pos[a] += qty
                self.trades += 1
            else:  # sell
                amt = order["amount"]
                if amt <= 0 or self.pos[a] <= 0:
                    self.rejected.append((a, "no_position"))
                    continue
                qty = min(amt, self.pos[a])
                proceeds = value(qty, op) * FEE_NUM // 10000
                self.balance += proceeds
                self.pos[a] -= qty
                self.trades += 1
        self.pending = []

    def run(self, bot_cmd):
        proc = subprocess.Popen(bot_cmd, stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, text=True, bufsize=1)
        try:
            for step in self.steps:
                self.apply_fills(step)
                for a in ASSETS:
                    c = step.get(a)
                    if c is None:
                        continue
                    line = json.dumps({"asset": a, "t": step["t"], "open": str(c["open"]),
                                       "high": str(c["high"]), "low": str(c["low"]),
                                       "close": str(c["close"]), "volume": "0"},
                                      separators=(",", ":"))
                    proc.stdin.write(line + "\n")
                    proc.stdin.flush()
                    ans = proc.stdout.readline()
                    if not ans:
                        raise RuntimeError(f"bot exited early at t={step['t']} asset={a}")
                    # latest close updates when the line is sent (before the answer matters)
                    self.latest_close[a] = c["close"]
                    try:
                        d = json.loads(ans)
                    except Exception:
                        d = {"action": "hold"}
                    self.decide(a, d, step)
                self.equity.append(self.total_holdings())
        finally:
            try:
                proc.stdin.close()
            except Exception:
                pass
            proc.wait(timeout=10)
        # end: forced sale of all positions at latest close, 0.3% fee, floored per position
        f = self.balance
        for a in ASSETS:
            if self.pos[a] and self.latest_close[a] is not None:
                f += value(self.pos[a], self.latest_close[a]) * FEE_NUM // 10000
        self.equity.append(f)
        return self.score(f)

    def decide(self, asset, d, step):
        if not isinstance(d, dict) or d.get("action") not in ("buy", "sell"):
            return
        pct = d.get("pct")
        if not isinstance(pct, int) or isinstance(pct, bool) or pct < 20 or pct > 100:
            return
        e = self.total_holdings()
        if d["action"] == "buy":
            spend = e * pct // 100
            # rejected if spend exceeds balance less pending buys' spends
            committed = sum(o["spend"] for o in self.pending if o["side"] == "buy")
            if spend > self.balance - committed:
                self.rejected.append((asset, "insufficient_btc_at_decide"))
                return
            self.pending.append({"asset": asset, "side": "buy", "spend": spend, "t": step["t"]})
        else:
            amt = (e * pct // 100) * 10**12 // self.latest_close[asset] \
                if self.latest_close[asset] else 0
            if amt <= 0 or self.pos[asset] <= 0:
                self.rejected.append((asset, "no_position_at_decide"))
                return
            self.pending.append({"asset": asset, "side": "sell", "amount": amt, "t": step["t"]})

    def score(self, final_btc):
        from fractions import Fraction
        peak = self.equity[0]
        # w = step where e_t / peak_t is smallest (exact integer comparison)
        best_e, best_peak = self.equity[0], self.equity[0]
        for e in self.equity:
            peak = max(peak, e)
            if Fraction(e, peak) < Fraction(best_e, best_peak):
                best_e, best_peak = e, peak
        dd = 1.0 - best_e / best_peak
        score = final_btc * best_e // best_peak  # floor(F * e_w / peak_w), exact
        return {
            "final_btc": final_btc,
            "final_btc_x": final_btc / 1e12,
            "worst_dd_pct": dd * 100,
            "score_pbtc": score,
            "score_x": score / 1e12,
            "trades": self.trades,
            "rejected": self.rejected,
            "equity_curve": self.equity,
        }


def synth_windows(kind):
    """Stress windows built from the practice window's own candles."""
    base = load_practice()
    if kind == "reversed":
        # play the window backwards (downtrend where it rose), relabelled with
        # increasing t so the bot's fill logic (next step = t + 15 min) still works
        out = []
        t = base[0]["t"]
        for s in reversed(base):
            ns = {"t": t}
            for a in ASSETS:
                ns[a] = dict(s[a])
            out.append(ns)
            t += STEP_MS
        return out
    if kind == "shuffled-blocks":
        # shuffle 24-candle (6h) blocks per asset independently: breaks trends, keeps vol
        import random
        rnd = random.Random(42)
        steps = []
        blocks = [base[i:i+24] for i in range(0, len(base), 24)]
        order = list(range(len(blocks)))
        rnd.shuffle(order)
        out = []
        t = base[0]["t"]
        for bi in order:
            for s in blocks[bi]:
                ns = {"t": t}
                for a in ASSETS:
                    ns[a] = dict(s[a])
                out.append(ns)
                t += STEP_MS
        return out
    if kind == "flat-chop":
        # scale every move toward the mean: returns * 0.3, keeps direction noise
        import math
        out = []
        closes = {a: [s[a]["close"] for s in base] for a in ASSETS}
        for i, s in enumerate(base):
            ns = {"t": s["t"]}
            for a in ASSETS:
                c0 = closes[a][0]
                prev = closes[a][i-1] if i else closes[a][0]
                # compress log-return toward 0 by 70%
                lr = math.log(closes[a][i]/prev) * 0.3 if i else 0.0
                new_close = (closes[a][i-1] if i else closes[a][0]) * math.exp(lr) if i else closes[a][0]
                # keep o/h/l shape around the new close
                ratio = new_close / closes[a][i]
                ns[a] = {k: int(v * ratio) for k, v in s[a].items()}
            out.append(ns)
        return out
    if kind == "halves-swapped":
        # Play the 2nd half first, then the 1st half (relabelled t): a regime
        # change mid-window — the rally first, then the flat half.
        out = []
        t = base[0]["t"]
        for s in list(base[144:]) + list(base[:144]):
            ns = {"t": t}
            for a in ASSETS:
                ns[a] = dict(s[a])
            out.append(ns)
            t += STEP_MS
        return out
    if kind == "shuffled-returns":
        # Shuffle 24-candle (6h) blocks of LOG RETURNS per asset, then rebuild
        # prices cumulatively: breaks the long trend but keeps continuity (no
        # artificial price jumps at block boundaries, unlike shuffled-blocks).
        import math, random
        rnd = random.Random(7)
        out = []
        # per-asset log-return series
        rets = {}
        for a in ASSETS:
            closes = [s[a]["close"] for s in base]
            rets[a] = [math.log(closes[i]/closes[i-1]) for i in range(1, len(closes))]
        # shuffle 24-return blocks per asset independently (last block shorter)
        orders = {}
        for a in ASSETS:
            blocks = [rets[a][i:i+24] for i in range(0, len(rets[a]), 24)]
            rnd.shuffle(blocks)
            orders[a] = [r for b in blocks for r in b]
        # rebuild: start from the first close of each asset, apply shuffled returns
        closes = {a: [base[0][a]["close"]] for a in ASSETS}
        for a in ASSETS:
            c = base[0][a]["close"]
            for r in orders[a]:
                c = c * math.exp(r)
                closes[a].append(c)
        for i, s in enumerate(base):
            ns = {"t": s["t"]}
            for a in ASSETS:
                ratio = closes[a][i] / s[a]["close"]
                ns[a] = {k: int(v * ratio) for k, v in s[a].items()}
            out.append(ns)
        return out
    raise ValueError(kind)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--window", default="practice",
                    choices=["practice", "reversed", "shuffled-blocks", "shuffled-returns", "flat-chop", "halves-swapped"])
    ap.add_argument("bot", nargs="+")
    args = ap.parse_args()
    steps = load_practice() if args.window == "practice" else synth_windows(args.window)
    eng = Engine(steps)
    res = eng.run(args.bot)
    print(f"window={args.window} steps={len(steps)} final={res['final_btc_x']:.6f} BTC "
          f"maxDD={res['worst_dd_pct']:.3f}% score={res['score_x']:.6f} "
          f"trades={res['trades']} rejected={len(res['rejected'])}")
    if res["rejected"]:
        print("  rejected:", res["rejected"][:10])
