"""Independent re-test of the four regime strategies.

Inputs: daily OHLC CSVs (Date,Open,High,Low,Close) for SPY and QQQ, daily VIX
close, optional VIX3M close. Signals use the close; trades fill at that close
(market-on-close). Costs are charged on every fill.
"""
import sys, json, math
import numpy as np, pandas as pd
from scipy.stats import norm

COST_ETF = 0.0002      # 2 bp per side, ETF trades
COST_OPT = 0.05        # $ per leg per share, option spread (slippage + fees)


def load(path):
    d = pd.read_csv(path)
    d.columns = [c.strip().lower() for c in d.columns]
    d["date"] = pd.to_datetime(d["date"])
    return d.set_index("date").sort_index()[["open", "high", "low", "close"]].dropna()


def stats(rets, dates, label):
    r = np.asarray(rets, float)
    if len(r) == 0:
        return {"strategy": label, "trades": 0}
    w, l = r[r > 0], r[r <= 0]
    eq = np.cumprod(1 + r)
    dd = (eq / np.maximum.accumulate(np.r_[1, eq])[1:] - 1).min()
    yrs = (dates[-1] - dates[0]).days / 365.25 or 1
    out = {"strategy": label, "trades": len(r), "win_rate": round(len(w) / len(r), 3),
           "profit_factor": round(w.sum() / -l.sum(), 2) if l.sum() < 0 else None,
           "avg_win_%": round(w.mean() * 100, 2) if len(w) else 0,
           "avg_loss_%": round(l.mean() * 100, 2) if len(l) else 0,
           "worst_%": round(r.min() * 100, 2), "max_dd_%": round(dd * 100, 1),
           "cagr_%": round((eq[-1] ** (1 / yrs) - 1) * 100, 2),
           "first": str(dates[0].date()), "last": str(dates[-1].date())}
    # out-of-sample split
    s = pd.Series(r, index=pd.DatetimeIndex(dates))
    for tag, part in (("pre2015", s[s.index < "2015"]), ("since2015", s[s.index >= "2015"])):
        if len(part):
            pw, pl = part[part > 0].sum(), -part[part <= 0].sum()
            out[f"pf_{tag}"] = round(pw / pl, 2) if pl > 0 else None
            out[f"win_{tag}"] = round((part > 0).mean(), 3)
    return out


def ibs_uptrend(spy):
    c, h, l = spy.close, spy.high, spy.low
    ibs = (c - l) / (h - l).replace(0, np.nan)
    sma200 = c.rolling(200).mean()
    rets, dates, i, n = [], [], 200, len(spy)
    while i < n:
        if ibs.iloc[i] <= 0.2 and c.iloc[i] > sma200.iloc[i]:
            e = c.iloc[i]
            j = i + 1
            while j < n and not (c.iloc[j] > h.iloc[j - 1]) and j - i < 5:
                j += 1
            j = min(j, n - 1)
            rets.append(c.iloc[j] / e - 1 - 2 * COST_ETF); dates.append(spy.index[j]); i = j + 1
        else:
            i += 1
    return rets, dates


def vix_spike(qqq, vix, thresh=27.7, max_hold=10):
    """Entry from the brief. Exit is MY assumption (close above 5-day avg or 10 days)."""
    d = qqq.join(vix.close.rename("vix"), how="inner")
    c, sma5 = d.close, d.close.rolling(5).mean()
    rets, dates, i, n = [], [], 5, len(d)
    while i < n:
        if d.vix.iloc[i] > thresh and c.iloc[i] < sma5.iloc[i]:
            e, j = c.iloc[i], i + 1
            while j < n and c.iloc[j] <= sma5.iloc[j] and j - i < max_hold:
                j += 1
            j = min(j, n - 1)
            rets.append(c.iloc[j] / e - 1 - 2 * COST_ETF); dates.append(d.index[j]); i = j + 1
        else:
            i += 1
    return rets, dates


def turn_of_month(spy, enter_from_end=4, exit_day=3):
    """MY assumed window: buy close of 4th-last trading day, sell close of 3rd trading day."""
    c = spy.close
    ym = c.index.to_period("M")
    rets, dates = [], []
    months = ym.unique()
    for a, b in zip(months[:-1], months[1:]):
        cur, nxt = c[ym == a], c[ym == b]
        if len(cur) < enter_from_end or len(nxt) < exit_day:
            continue
        e, x = cur.iloc[-enter_from_end], nxt.iloc[exit_day - 1]
        rets.append(x / e - 1 - 2 * COST_ETF); dates.append(nxt.index[exit_day - 1])
    return rets, dates


def bs_put(S, K, T, v):
    if T <= 0 or v <= 0:
        return max(K - S, 0.0)
    d1 = (math.log(S / K) + 0.5 * v * v * T) / (v * math.sqrt(T))
    return K * norm.cdf(-(d1 - v * math.sqrt(T))) - S * norm.cdf(-d1)


def put_spread(spy, vix, vix3m=None, risk=0.01, skew=0.0):
    """Friday: sell 1σ / buy 2σ 1-week put spread, priced Black-Scholes with IV = VIX
    (+skew per σ OTM), held to next Friday close. Return = P&L / account, sized so a
    full max loss costs `risk` of the account."""
    d = spy.join(vix.close.rename("vix"), how="inner")
    if vix3m is not None:
        d = d.join(vix3m.close.rename("v3m"), how="left")
    d["sma200"] = d.close.rolling(200).mean()
    fri = d[d.index.weekday == 4]
    rets, dates = [], []
    for t, row in fri.iterrows():
        if not (row.close > row.sma200 and row.vix < 25):
            continue
        if vix3m is not None and not (row.vix < row.v3m):
            continue
        later = d[(d.index > t) & (d.index <= t + pd.Timedelta(days=7))]
        if later.empty:
            continue
        S, v, T = row.close, row.vix / 100, 5 / 252   # Contango Shield spec: sigma = S*VIX*sqrt(5/252)
        sig = S * v * math.sqrt(T)
        ks, kl = math.floor(S - sig), math.floor(S - 2 * sig)
        if ks <= kl:
            kl = ks - 1
        credit = bs_put(S, ks, T, v + skew) - bs_put(S, kl, T, v + 2 * skew) - 2 * COST_OPT
        if credit <= 0:
            continue
        ST = later.close.iloc[-1]
        pnl = credit - (max(ks - ST, 0) - max(kl - ST, 0))
        maxloss = (ks - kl) - credit
        rets.append(risk * pnl / maxloss); dates.append(later.index[-1])
    return rets, dates


def run(spy_p, qqq_p, vix_p, vix3m_p=None):
    spy, qqq, vix = load(spy_p), load(qqq_p), load(vix_p)
    v3 = load(vix3m_p) if vix3m_p else None
    res = [stats(*put_spread(spy, vix, v3), "Weekly Put Spread SPY (1% risk/trade)"),
           stats(*put_spread(spy, vix, v3, skew=0.03), "Weekly Put Spread SPY, with put skew"),
           stats(*ibs_uptrend(spy), "IBS-Uptrend SPY"),
           stats(*vix_spike(qqq, vix), "VIX-Spike Reversion QQQ"),
           stats(*turn_of_month(spy), "Turn-of-Month SPY")]
    return res


if __name__ == "__main__":
    print(json.dumps(run(*sys.argv[1:]), indent=1))
