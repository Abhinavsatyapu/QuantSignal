"""Forward paper trading for Strategy A vs B.

A run paper-trades BOTH strategies of a comparison on the same pair, side by side,
each with its own cash book, using the exact rules the backtester uses:

  * signals are the strategy's target weights at the latest daily CLOSE
    (same code path as the backtest, parameters = walk-forward's latest choice)
  * a changed target becomes a PENDING order, filled at the first poll while the
    US market is open, at the live/delayed quote: buys at the ask, sells at the
    bid, or last price +/- half-spread + slippage when no bid/ask is given
  * commissions, slippage and short borrow are charged with the Quant Lab costs
  * positions are marked to the current quote (market open) or the last close

Nothing is ever sent to a broker.
"""
from __future__ import annotations

import datetime as dt
import math
import threading
import time
import uuid

import numpy as np
import pandas as pd

from .data import NY, Data, market_open
from .strategies import LIBRARY, run as run_strategy

KEY = "ab_paper_runs"
LOCK = threading.Lock()
MAX_RUNS = 12
MAX_POINTS = 2500
DEFAULT_COSTS = {"fee_bps": 0.5, "spread_bps": 4.0, "slippage_bps": 2.0, "borrow_bps": 50.0}


def _r(x, n=4):
    try:
        x = float(x)
        return round(x, n) if math.isfinite(x) else None
    except (TypeError, ValueError):
        return None


def now_ny() -> str:
    return dt.datetime.now(NY).strftime("%Y-%m-%d %H:%M:%S ET")


def _book(cap: float, syms) -> dict:
    return {"cash": cap, "start_cash": cap, "qty": {s: 0.0 for s in syms}, "avg": {s: 0.0 for s in syms},
            "target": {s: 0.0 for s in syms}, "signal_date": None, "pending": None, "trades": [], "equity": [],
            "realized": 0.0, "fees": 0.0, "slippage": 0.0, "borrow": 0.0, "borrow_date": None, "last_signal": None}


class ABPaper:
    def __init__(self, data: Data, log=print):
        self.data, self.db, self.log = data, data.db, log
        self._sig_cache: dict = {}

    # ------------------------------------------------------------ storage
    def runs(self) -> list[dict]:
        return self.db.kv_get(KEY) or []

    def save(self, runs):
        self.db.kv_set(KEY, runs)

    def costs(self):
        return {**DEFAULT_COSTS, **(self.db.kv_get("costs") or {})}

    # ------------------------------------------------------------ lifecycle
    def start(self, a, b, y, x, capital, params_a=None, params_b=None, source=None) -> dict:
        for k in (a, b):
            if k not in LIBRARY:
                raise ValueError(f"unknown strategy {k}")
        if a == b:
            raise ValueError("pick two different strategies")
        y, x = y.upper().strip(), x.upper().strip()
        if capital <= 0:
            raise ValueError("capital must be positive")
        p = self.data.panel([y, x])
        if not p["ok"]:
            raise ValueError("no daily data for this pair yet — run a comparison or backtest on it first")
        with LOCK:
            runs = self.runs()
            if sum(1 for r in runs if r["status"] != "stopped") >= MAX_RUNS:
                raise ValueError(f"at most {MAX_RUNS} active paper runs — stop one first")
            run = {"id": uuid.uuid4().hex[:10], "a": a, "b": b, "y": y, "x": x, "capital": float(capital), "status": "active",
                   "created": time.time(), "created_ny": now_ny(), "source": source,
                   "params": {"A": {**LIBRARY[a].defaults, **(params_a or {})}, "B": {**LIBRARY[b].defaults, **(params_b or {})}},
                   "books": {"A": _book(float(capital), [y, x]), "B": _book(float(capital), [y, x])}, "events": [f"{now_ny()} · started"]}
            runs.insert(0, run)
            self.save(runs)
        self.poll_all(force=True)
        return run

    def stop(self, rid) -> dict:
        """Flatten both books at the next quote while the market is open, then stop."""
        with LOCK:
            runs = self.runs()
            r = next((r for r in runs if r["id"] == rid), None)
            if not r:
                raise KeyError(rid)
            if r["status"] == "active":
                r["status"] = "stopping"
                for bk in r["books"].values():
                    if any(abs(q) > 1e-9 for q in bk["qty"].values()):
                        bk["pending"] = {"w": {s: 0.0 for s in bk["qty"]}, "signal_date": bk.get("signal_date"), "created": now_ny(), "reason": "stop requested — close all"}
                    else:
                        bk["pending"] = None
                r["events"].append(f"{now_ny()} · stop requested")
            self.save(runs)
        self.poll_all(force=True)
        return r

    def delete(self, rid):
        with LOCK:
            runs = [r for r in self.runs() if r["id"] != rid]
            self.save(runs)

    # ------------------------------------------------------------ signals
    def signals(self, run, C, O):
        """Target weights at the last close for A and B (cached per close date)."""
        key = (run["id"], str(C.index[-1].date()), len(C))
        if self._sig_cache.get(run["id"], (None,))[0] == key:
            return self._sig_cache[run["id"]][1]
        out = {}
        for lab in ("A", "B"):
            k = run[lab.lower()]
            o = run_strategy(k, C, O, run["params"][lab])
            w = o.weights.iloc[-1].fillna(0.0)
            d = {}
            for name, ser in o.diag.items():
                if isinstance(ser, pd.Series) and len(ser) and (name in ("z", "beta", "gate") or name.startswith("z_")):
                    v = ser.iloc[-1]
                    d[name] = _r(float(v), 3) if v is not None and not isinstance(v, (bool, np.bool_)) else bool(v)
            out[lab] = {"w": {s: float(w.get(s, 0.0)) for s in C.columns}, "diag": d, "date": str(C.index[-1].date())}
        self._sig_cache[run["id"]] = (key, out)
        return out

    # ------------------------------------------------------------ one poll for every run
    def poll_all(self, force=False) -> dict:
        with LOCK:
            runs = self.runs()
            if not runs:
                return {"runs": 0}
            is_open = market_open()
            syms = sorted({s for r in runs if r["status"] != "stopped" for s in (r["y"], r["x"])})
            if syms:
                try:
                    self.data.ensure(syms)
                except Exception as e:
                    self.log(f"ab-paper: data refresh failed {e}")
            quotes = {s: self.data.quote(s, max_age=20) for s in syms} if is_open else {}
            for r in runs:
                if r["status"] == "stopped":
                    continue
                try:
                    self._poll(r, quotes, is_open)
                except Exception as e:
                    r.setdefault("events", []).append(f"{now_ny()} · error: {str(e)[:200]}")
                    r["events"] = r["events"][-200:]
                    self.log(f"ab-paper {r['id']}: {e}")
            self.save(runs)
            return {"runs": len(runs), "market_open": is_open}

    def _poll(self, r, quotes, is_open):
        y, x = r["y"], r["x"]
        p = self.data.panel([y, x])
        if not p["ok"]:
            r["note"] = "daily data unavailable: " + "; ".join(p["warnings"])
            return
        C, O = p["close"][[y, x]], p["open"][[y, x]]
        last_close = {s: float(C[s].iloc[-1]) for s in (y, x)}
        c = self.costs()
        half = (c["spread_bps"] / 2 + c["slippage_bps"]) / 1e4
        fee = c["fee_bps"] / 1e4
        borrow_d = c["borrow_bps"] / 1e4 / 252
        sig = self.signals(r, C, O) if r["status"] == "active" else None
        today = dt.datetime.now(NY).date().isoformat()

        def okq(q):
            return bool(q and q.get("price") and q.get("status") in ("live", "delayed"))

        live_ok = is_open and all(okq(quotes.get(s)) for s in (y, x))
        mark = {s: (quotes[s]["price"] if live_ok else last_close[s]) for s in (y, x)}
        r["marks"] = {s: {"price": _r(mark[s]), "status": (quotes[s].get("status") if live_ok else "last close"),
                          "source": (quotes[s].get("source") if live_ok else "daily close " + str(C.index[-1].date())),
                          "time": (quotes[s].get("provider_time") if live_ok else None),
                          "bid": _r((quotes.get(s) or {}).get("bid")), "ask": _r((quotes.get(s) or {}).get("ask"))} for s in (y, x)}
        r["market_open"] = is_open
        r["last_poll"] = now_ny(); r["last_poll_ts"] = time.time()
        r["close_date"] = str(C.index[-1].date())

        for lab in ("A", "B"):
            bk = r["books"][lab]
            # 1) new daily signal -> pending order
            if sig:
                s = sig[lab]
                bk["last_signal"] = s
                if s["date"] != bk.get("signal_date"):
                    bk["signal_date"] = s["date"]
                    changed = any(abs(s["w"][k] - bk["target"].get(k, 0.0)) > 1e-9 for k in (y, x))
                    if changed:
                        bk["pending"] = {"w": s["w"], "signal_date": s["date"], "created": now_ny(),
                                         "reason": _describe(bk["target"], s["w"], y, x)}
                    elif bk.get("pending") and not bk["pending"].get("reason", "").startswith("stop"):
                        bk["pending"] = None   # target reverted to what we hold
            # 2) borrow on shorts, once per weekday
            if bk.get("borrow_date") != today and dt.datetime.now(NY).weekday() < 5:
                short = sum(-q * mark[k] for k, q in bk["qty"].items() if q < 0)
                if short > 0 and bk.get("borrow_date"):
                    b = short * borrow_d
                    bk["cash"] -= b; bk["borrow"] += b
                bk["borrow_date"] = today
            # 3) execute pending order at the live quote
            pend = bk.get("pending")
            if pend and live_ok:
                eq = bk["cash"] + sum(q * mark[k] for k, q in bk["qty"].items())
                fills = []
                for k in (y, x):
                    tgt = pend["w"].get(k, 0.0) * eq / mark[k] if pend["w"].get(k, 0.0) else 0.0
                    dq = tgt - bk["qty"][k]
                    if abs(dq * mark[k]) < 1.0 and tgt != 0:
                        continue
                    if abs(dq) < 1e-9:
                        continue
                    q = quotes[k]
                    bid, ask = q.get("bid"), q.get("ask")
                    if dq > 0 and ask and ask > 0:
                        px, how = float(ask), "ask"
                    elif dq < 0 and bid and bid > 0:
                        px, how = float(bid), "bid"
                    else:
                        px, how = mark[k] * (1 + half * np.sign(dq)), "last±cost"
                    f = abs(dq) * px * fee
                    slip = abs(dq) * abs(px - mark[k])
                    realized = _apply(bk, k, dq, px)
                    bk["cash"] -= dq * px + f
                    bk["fees"] += f; bk["slippage"] += slip; bk["realized"] += realized - f
                    fills.append({"symbol": k, "side": "BUY" if dq > 0 else "SELL", "qty": _r(dq, 4), "price": _r(px, 4), "fill": how,
                                  "quote": q.get("status"), "source": q.get("source"), "fee": _r(f, 4), "realized": _r(realized - f, 2)})
                bk["target"] = dict(pend["w"])
                bk["pending"] = None
                if fills:
                    t = {"time": now_ny(), "ts": time.time(), "signal_date": pend["signal_date"], "action": pend["reason"], "fills": fills,
                         "realized": _r(sum(f["realized"] or 0 for f in fills), 2)}
                    bk["trades"] = (bk["trades"] + [t])[-400:]
                    self.log(f"ab-paper {r['id']} {lab}({r[lab.lower()]}) {y}/{x}: {pend['reason']} · " +
                             ", ".join(f"{f['side']} {abs(f['qty']):.2f} {f['symbol']} @ {f['price']}" for f in fills))
            # 4) mark to market
            pos_val = sum(q * mark[k] for k, q in bk["qty"].items())
            eq = bk["cash"] + pos_val
            bk["unrealized"] = _r(sum(q * (mark[k] - bk["avg"][k]) for k, q in bk["qty"].items()), 2)
            bk["equity_now"] = _r(eq, 2)
            bk["pnl"] = _r(eq - bk["start_cash"], 2)
            bk["ret"] = _r(eq / bk["start_cash"] - 1, 6)
            bk["gross"] = _r(sum(abs(q * mark[k]) for k, q in bk["qty"].items()), 2)
            label = now_ny() if live_ok else str(C.index[-1].date())
            pts = bk["equity"]
            if live_ok or not pts or pts[-1][0] != label:
                if pts and pts[-1][0] == label:
                    pts[-1][1] = _r(eq, 2)
                else:
                    pts.append([label, _r(eq, 2)])
                bk["equity"] = pts[-MAX_POINTS:]

        if r["status"] == "stopping" and not any(bk.get("pending") for bk in r["books"].values()):
            r["status"] = "stopped"; r["events"].append(f"{now_ny()} · stopped (all positions closed)")
        r["events"] = r["events"][-200:]


def _apply(bk, k, dq, px) -> float:
    """Update quantity / average cost; return realized P&L (before fees) of the closed part."""
    q0, a0 = bk["qty"][k], bk["avg"][k]
    q1 = q0 + dq
    realized = 0.0
    if q0 == 0 or np.sign(q0) == np.sign(dq):
        bk["avg"][k] = (q0 * a0 + dq * px) / q1 if q1 else 0.0
    else:
        closed = min(abs(dq), abs(q0)) * np.sign(q0)
        realized = closed * (px - a0)
        if abs(dq) > abs(q0):
            bk["avg"][k] = px            # flipped through zero
        elif abs(q1) < 1e-9:
            bk["avg"][k] = 0.0
    bk["qty"][k] = 0.0 if abs(q1) < 1e-9 else q1
    return float(realized)


def _describe(old, new, y, x) -> str:
    def leg(w):
        return "flat" if abs(w) < 1e-9 else ("long" if w > 0 else "short") + f" {abs(w) * 100:.0f}%"
    if all(abs(new[s]) < 1e-9 for s in (y, x)):
        return "exit — signal flat"
    if all(abs(old.get(s, 0)) < 1e-9 for s in (y, x)):
        return f"entry — {y} {leg(new[y])}, {x} {leg(new[x])} of equity"
    return f"change — {y} {leg(new[y])}, {x} {leg(new[x])} of equity"
