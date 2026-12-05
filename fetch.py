"""Download daily OHLC history for the regime-strategy backtest (SPY, QQQ, VIX, VIX3M)."""
import csv, io, json, time, urllib.request, os
UA = {"User-Agent": "Mozilla/5.0"}
os.makedirs("data", exist_ok=True)

def get(url):
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60).read().decode()

def yahoo(sym):
    j = json.loads(get(f"https://query1.finance.yahoo.com/v8/finance/chart/{sym}?period1=0&period2={int(time.time())}&interval=1d"))
    r = j["chart"]["result"][0]; q = r["indicators"]["quote"][0]
    rows = [(time.strftime("%Y-%m-%d", time.gmtime(t)), o, h, l, c) for t, o, h, l, c in
            zip(r["timestamp"], q["open"], q["high"], q["low"], q["close"]) if None not in (o, h, l, c)]
    return rows

def stooq(sym):
    rd = csv.reader(io.StringIO(get(f"https://stooq.com/q/d/l/?s={sym}&i=d")))
    next(rd); return [(r[0], *map(float, r[1:5])) for r in rd if len(r) >= 5]

def cboe(name):
    rd = csv.reader(io.StringIO(get(f"https://cdn.cboe.com/api/global/us_indices/daily_prices/{name}_History.csv")))
    hdr = next(rd); out = []
    for r in rd:
        m, d, y = r[0].split("/"); out.append((f"{y}-{int(m):02d}-{int(d):02d}", *map(float, r[1:5])))
    return out

jobs = {"spy": [lambda: yahoo("SPY"), lambda: stooq("spy.us")],
        "qqq": [lambda: yahoo("QQQ"), lambda: stooq("qqq.us")],
        "vix": [lambda: cboe("VIX"), lambda: yahoo("%5EVIX")],
        "vix3m": [lambda: cboe("VIX3M"), lambda: yahoo("%5EVIX3M")],
        "vxn": [lambda: cboe("VXN"), lambda: yahoo("%5EVXN")],
        "rvx": [lambda: cboe("RVX"), lambda: yahoo("%5ERVX")],
        "iwm": [lambda: yahoo("IWM"), lambda: stooq("iwm.us")],
        "dia": [lambda: yahoo("DIA"), lambda: stooq("dia.us")],
        "vxd": [lambda: cboe("VXD"), lambda: yahoo("%5EVXD")]}
for name, srcs in jobs.items():
    for i, f in enumerate(srcs):
        try:
            rows = f()
            if len(rows) > 1000:
                break
        except Exception as e:
            print(name, "source", i, "failed:", e)
    with open(f"data/{name}.csv", "w", newline="") as fh:
        w = csv.writer(fh); w.writerow(["Date", "Open", "High", "Low", "Close"]); w.writerows(rows)
    print(name, len(rows), rows[0][0], rows[-1][0], "source", i)

# --- stock universe for Pullback-Squeeze Weekly Long ---
TICKERS = """AAPL MSFT NVDA AMZN GOOGL META TSLA AVGO AMD NFLX ORCL CRM ADBE INTC CSCO QCOM TXN MU AMAT
LRCX KLAC SHOP PLTR UBER ABNB SNOW COIN PANW CRWD NOW INTU JPM BAC WFC GS MS C V MA PYPL
UNH JNJ PFE MRK ABBV LLY AMGN GILD BMY CVS WMT COST HD LOW TGT NKE SBUX MCD KO PEP PG
DIS XOM CVX COP BA CAT DE GE HON LMT RTX UPS FDX T VZ""".split()
os.makedirs("data/stocks", exist_ok=True)
for t in TICKERS:
    rows = None
    for f in (lambda: yahoo(t), lambda: stooq(t.lower() + ".us")):
        try:
            rows = f(); break
        except Exception as e:
            print(t, "failed:", e)
        time.sleep(0.5)
    if rows:
        with open(f"data/stocks/{t}.csv", "w", newline="") as fh:
            w = csv.writer(fh); w.writerow(["Date", "Open", "High", "Low", "Close"]); w.writerows(rows)
        print(t, len(rows), rows[0][0])
