"""Low-latency price layer for live stat-arb.

Two feeds, merged per symbol (freshest price wins, bid/ask from Nasdaq):

  1. Finnhub real-time trade websocket (wss://ws.finnhub.io) — every US trade
     print, pushed as it happens. Used when FINNHUB_API_KEY is set.
  2. Nasdaq quote API — real-time Nasdaq Last Sale with bid/ask, refreshed in a
     background thread. "Hot" symbols (legs of open positions and of pairs near
     their entry band) refresh every HOT_SECONDS; the rest every COLD_SECONDS,
     so the request rate stays polite.

The trading loop reads from memory only (no HTTP in the decision path); each
quote carries its age so stale prices are never traded.
"""
from __future__ import annotations

import asyncio
import json
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor

HOT_SECONDS = 2.0
COLD_SECONDS = 12.0
MAX_AGE_TRADE = 15.0          # never trade on a price older than this (seconds)


class PriceStream:
    def __init__(self, data, log=print):
        self.data, self.log = data, log
        self.q: dict[str, dict] = {}          # merged quote per symbol
        self.watch: set[str] = set()
        self.hot: set[str] = set()
        self.last_poll: dict[str, float] = {}
        self.lock = threading.Lock()
        self.key = os.environ.get("FINNHUB_API_KEY", "").strip()
        self.ws_state = {"enabled": bool(self.key), "connected": False, "messages": 0, "last_msg": None, "error": None, "subscribed": []}
        self.nq_state = {"requests": 0, "errors": 0, "last_error": None, "last_cycle_ms": None}
        self._subs: set[str] = set()
        self._stop = False
        self._started = False

    # ------------------------------------------------------------ public
    def start(self):
        if self._started:
            return
        self._started = True
        threading.Thread(target=self._nasdaq_loop, daemon=True, name="nasdaq-poll").start()
        if self.key:
            threading.Thread(target=lambda: asyncio.run(self._ws_main()), daemon=True, name="finnhub-ws").start()

    def set_watch(self, symbols, hot=()):
        with self.lock:
            self.watch = {s.upper() for s in symbols}
            self.hot = {s.upper() for s in hot} & self.watch

    def get(self, sym: str) -> dict:
        q = self.q.get(sym.upper())
        if not q:
            return {"symbol": sym, "status": "unavailable", "error": "no price yet"}
        out = dict(q)
        age = time.time() - max(q.get("trade_at") or 0, q.get("nq_at") or 0)
        out["age_s"] = round(age, 2)
        if age > MAX_AGE_TRADE:
            out["status"] = "stale"
        return out

    def state(self) -> dict:
        ages = [self.get(s).get("age_s") for s in self.watch if s in self.q]
        ages = [a for a in ages if a is not None]
        return {"finnhub": self.ws_state, "nasdaq": self.nq_state, "watching": len(self.watch), "hot": sorted(self.hot),
                "median_age_s": round(sorted(ages)[len(ages) // 2], 2) if ages else None}

    # ------------------------------------------------------------ Nasdaq (bid/ask + real-time last sale)
    def _nasdaq_loop(self):
        pool = ThreadPoolExecutor(max_workers=6)
        while not self._stop:
            t0 = time.time()
            from .data import market_open
            with self.lock:
                watch, hot = set(self.watch), set(self.hot)
            due = [s for s in watch if t0 - self.last_poll.get(s, 0) >= (HOT_SECONDS if s in hot else COLD_SECONDS)]
            if due and market_open():
                for s in due:
                    self.last_poll[s] = t0
                list(pool.map(self._nasdaq_one, due))
                self.nq_state["last_cycle_ms"] = round((time.time() - t0) * 1000)
            time.sleep(max(0.25, 0.5 - (time.time() - t0)))

    def _nasdaq_one(self, s):
        nq = self.data.nasdaq
        if not nq:
            return
        try:
            r = nq.quote(s)
            self.nq_state["requests"] += 1
        except Exception as e:
            self.nq_state["errors"] += 1; self.nq_state["last_error"] = f"{s}: {str(e)[:120]}"
            # fall back to the Hyperliquid stock-perp mid (24/7 venue) when Nasdaq fails
            h = self.data.hl.quote(s) if getattr(self.data, "hl", None) else None
            if h:
                self._merge(s, nq_price=h["price"], bid=None, ask=None, status="live", src=h["source"], ptime=h.get("provider_time"))
            return
        self._merge(s, nq_price=r["price"], bid=r.get("bid"), ask=r.get("ask"), status=r["status"], src=r["source"], ptime=r.get("provider_time"))

    def _merge(self, s, nq_price, bid, ask, status, src, ptime):
        now = time.time()
        with self.lock:
            q = self.q.setdefault(s, {"symbol": s})
            q.update(nq_price=nq_price, bid=bid, ask=ask, nq_status=status, nq_time=ptime, nq_at=now, nq_source=src)
            self._resolve(q)

    def _resolve(self, q):
        """Freshest price wins; label where it came from."""
        ta, na = q.get("trade_at") or 0, q.get("nq_at") or 0
        if ta and ta >= na - 1 and q.get("trade_price"):
            q.update(price=q["trade_price"], source="Finnhub trade stream", status="live", provider_time=q.get("trade_time"))
        elif q.get("nq_price"):
            q.update(price=q["nq_price"], source=q.get("nq_source"), status=q.get("nq_status") or "delayed", provider_time=q.get("nq_time"))
        q["fetched_at"] = max(ta, na)

    # ------------------------------------------------------------ Finnhub websocket (trade prints)
    async def _ws_main(self):
        import websockets
        url = f"wss://ws.finnhub.io?token={self.key}"
        backoff = 1
        while not self._stop:
            try:
                async with websockets.connect(url, ping_interval=20, ping_timeout=20, max_queue=4096) as ws:
                    self.ws_state.update(connected=True, error=None); backoff = 1
                    self._subs = set()
                    self.log("stream: Finnhub websocket connected")
                    sync = asyncio.create_task(self._ws_sync(ws))
                    try:
                        async for raw in ws:
                            self._ws_msg(raw)
                    finally:
                        sync.cancel()
            except Exception as e:
                self.ws_state.update(connected=False, error=str(e)[:200])
                self.log(f"stream: Finnhub websocket error {str(e)[:160]} — reconnecting in {backoff}s")
            self.ws_state["connected"] = False
            await asyncio.sleep(backoff); backoff = min(backoff * 2, 60)

    async def _ws_sync(self, ws):
        """Keep websocket subscriptions equal to the watch list (Finnhub free: 50 symbols)."""
        while True:
            with self.lock:
                hot, rest = sorted(self.hot)[:50], sorted(self.watch - self.hot)
            want = set(hot + rest[: max(0, 50 - len(hot))])
            for s in sorted(want - self._subs):
                await ws.send(json.dumps({"type": "subscribe", "symbol": s}))
            for s in sorted(self._subs - want):
                await ws.send(json.dumps({"type": "unsubscribe", "symbol": s}))
            self._subs = want
            self.ws_state["subscribed"] = sorted(want)
            await asyncio.sleep(2)

    def _ws_msg(self, raw):
        try:
            m = json.loads(raw)
        except Exception:
            return
        if m.get("type") == "error":
            self.ws_state["error"] = str(m.get("msg"))[:200]; return
        if m.get("type") != "trade":
            return
        now = time.time()
        last: dict[str, dict] = {}
        for t in m.get("data") or []:
            s = (t.get("s") or "").upper()
            if s and t.get("p") and (s not in last or t.get("t", 0) >= last[s].get("t", 0)):
                last[s] = t
        with self.lock:
            for s, t in last.items():
                q = self.q.setdefault(s, {"symbol": s})
                q.update(trade_price=float(t["p"]), trade_at=now, trade_time=time.strftime("%H:%M:%S", time.gmtime(t.get("t", now * 1000) / 1000)) + " UTC",
                         trade_lag_ms=round(now * 1000 - t.get("t", now * 1000)))
                self._resolve(q)
        self.ws_state["messages"] += 1; self.ws_state["last_msg"] = now
