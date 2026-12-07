"""Analyse the practice window: BTC-quoted 15m closes for ETH/SOL/RAY (Dec 1-4 2026)."""
import gzip, json, math, statistics

K = "/home/hatch/workspace/makefun-btc-ledger/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit/dataset/candles"

def load(name):
    rows = []
    with gzip.open(f"{K}/{name}.ndjson.gz", "rt") as f:
        for line in f:
            rows.append(json.loads(line))
    return rows

btc = load("BTC")
assets = {a: load(a) for a in ("ETH", "SOL", "RAY")}

# BTC-quoted close in pBTC per whole unit (float for analysis only)
for name, rows in assets.items():
    closes = []
    for r, b in zip(rows, btc):
        assert r["t"] == b["t"]
        closes.append(float(r["c"]) / float(b["c"]) * 1e12)
    rets = [math.log(closes[i+1]/closes[i]) for i in range(len(closes)-1)]
    total = closes[-1]/closes[0] - 1
    # buy-and-hold max drawdown (equity marked at closes)
    peak, dd = closes[0], 0.0
    for c in closes:
        peak = max(peak, c)
        dd = max(dd, (peak - c)/peak)
    vol = statistics.pstdev(rets)
    # 1-lag autocorrelation of log returns
    m = statistics.mean(rets)
    num = sum((rets[i]-m)*(rets[i+1]-m) for i in range(len(rets)-1))
    den = sum((r-m)**2 for r in rets)
    ac1 = num/den if den else 0
    up = sum(1 for r in rets if r > 0)
    print(f"{name}: candles={len(closes)} total_return={total*100:+.2f}% "
          f"buyhold_maxDD={dd*100:.2f}% vol/candle={vol*100:.3f}% "
          f"ac1={ac1:+.3f} up_candles={up}/{len(rets)} "
          f"first_close={closes[0]:.0f} last_close={closes[-1]:.0f} pBTC")

# Cross-asset correlation of returns
import itertools
series = {}
for name, rows in assets.items():
    closes = [float(r["c"])/float(b["c"])*1e12 for r, b in zip(rows, btc)]
    series[name] = [math.log(closes[i+1]/closes[i]) for i in range(len(closes)-1)]
for a, b in itertools.combinations(series, 2):
    xa, xb = series[a], series[b]
    ma, mb = statistics.mean(xa), statistics.mean(xb)
    cov = sum((x-ma)*(y-mb) for x, y in zip(xa, xb))/len(xa)
    corr = cov/(statistics.pstdev(xa)*statistics.pstdev(xb))
    print(f"corr {a}-{b}: {corr:+.3f}")

# Regime split: first half vs second half total returns
for name, rows in assets.items():
    closes = [float(r["c"])/float(b["c"])*1e12 for r, b in zip(rows, btc)]
    h = len(closes)//2
    print(f"{name}: 1st half {closes[h]/closes[0]-1:+.2%}  2nd half {closes[-1]/closes[h]-1:+.2%}")
