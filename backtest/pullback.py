"""Pullback-Squeeze Weekly Long, rules as stated by the user's bot:
Friday close: SMA50 > SMA200, SMA20 < SMA50, this week's range% < each of the prior two
weeks' range%, Friday close in top 30% of the week's range. Buy Monday open, $15k each,
max 8 per week, 6% stop checked on daily lows, else exit Friday close. 5 bp per side.
"""
import glob, os, json, sys
import numpy as np, pandas as pd
from engine import load

POS, MAXN, STOP, COST, CAP = 15_000, 8, 0.06, 0.0005, 240_000


def weekly_signals(d):
    c = d.close
    d = d.assign(s20=c.rolling(20).mean(), s50=c.rolling(50).mean(), s200=c.rolling(200).mean())
    wk = d.index.to_period("W-FRI")
    g = d.groupby(wk)
    w = pd.DataFrame({"hi": g.high.max(), "lo": g.low.min(), "cl": g.close.last(),
                      "last_day": g.apply(lambda x: x.index[-1]),
                      "s20": g.s20.last(), "s50": g.s50.last(), "s200": g.s200.last()})
    w["rng"] = (w.hi - w.lo) / w.cl
    w["sig"] = ((w.s50 > w.s200) & (w.s20 < w.s50) & (w.rng < w.rng.shift(1)) &
                (w.rng < w.rng.shift(2)) & ((w.cl - w.lo) >= 0.7 * (w.hi - w.lo)))
    return w


def backtest(stocks, qqq, start="2010-01-01", pick="squeeze"):
    q50 = qqq.close.rolling(50).mean()
    cands = []
    for t, d in stocks.items():
        w = weekly_signals(d)
        for p, row in w[w.sig].iterrows():
            nxt = d[(d.index > row.last_day)]
            if nxt.empty:
                continue
            week = nxt[nxt.index.to_period("W-FRI") == nxt.index[0].to_period("W-FRI")]
            cands.append((p, t, row.rng, row.last_day, week))
    trades = []
    by_week = {}
    for c in cands:
        by_week.setdefault(c[0], []).append(c)
    for p in sorted(by_week):
        lst = by_week[p]
        if lst[0][3] < pd.Timestamp(start):
            continue
        lst.sort(key=lambda x: x[2])  # tightest squeeze first
        for _, t, _, sigday, week in lst[:MAXN]:
            e = week.open.iloc[0]; stop = e * (1 - STOP); x, how = week.close.iloc[-1], "fri"
            for _, b in week.iterrows():
                if b.low <= stop:
                    x, how = min(stop, b.open), "stop"; break
            sh = POS / e
            pnl = sh * (x - e) - COST * POS - COST * sh * x
            qb = sigday in q50.index and qqq.close.get(sigday, np.nan) < q50.get(sigday, np.nan)
            trades.append({"date": week.index[-1], "tkr": t, "pnl": pnl, "exit": how, "qqq_below50": bool(qb)})
    return pd.DataFrame(trades)


def summary(tr, label):
    if tr.empty:
        return {"set": label, "trades": 0}
    p = tr.pnl; w, l = p[p > 0], p[p <= 0]
    wk = tr.groupby("date").pnl.sum().sort_index()
    eq = CAP + wk.cumsum(); dd = (eq / eq.cummax() - 1).min()
    yrs = max((wk.index[-1] - wk.index[0]).days / 365.25, 0.1)
    return {"set": label, "trades": len(p), "win": round(len(w) / len(p), 3),
            "pf": round(w.sum() / -l.sum(), 2), "avg_win": round(w.mean()), "avg_loss": round(l.mean()),
            "exp": round(p.mean()), "total": round(p.sum()), "total_%": round(p.sum() / CAP * 100, 1),
            "per_yr_%": round(p.sum() / CAP * 100 / yrs, 1), "max_dd_%": round(dd * 100, 1),
            "stops": int((tr.exit == "stop").sum()),
            "sharpe": round(wk.mean() / wk.std() * np.sqrt(52), 2) if wk.std() else None}


if __name__ == "__main__":
    D = sys.argv[1]
    stocks = {os.path.basename(f)[:-4]: load(f) for f in glob.glob(f"{D}/stocks/*.csv")}
    qqq = load(f"{D}/qqq.csv")
    tr = backtest(stocks, qqq)
    tr.to_csv("/home/claude/bt/pullback_trades.csv", index=False)
    out = [summary(tr, "2010-2026 all"), summary(tr[tr.qqq_below50], "2010-2026 QQQ<50d"),
           summary(tr[tr.date >= "2023"], "2023-2026 all"), summary(tr[(tr.date >= "2023") & tr.qqq_below50], "2023-2026 QQQ<50d"),
           summary(tr[tr.date < "2015"], "2010-2014"), summary(tr[(tr.date >= "2015") & (tr.date < "2023")], "2015-2022")]
    for o in out:
        print(json.dumps(o))
    tr["yr"] = pd.to_datetime(tr.date).dt.year
    print(tr.groupby("yr").pnl.agg(["count", "sum"]).round(0).to_string())
