"""Price stream merge + fast live engine: z-score from the streamed price, beta-weighted
legs, entry/exit, and the book persisted after each trade."""
import json, time
import numpy as np
import pytest
from conftest import synth_panel, FakeProvider


class FakeNasdaq:
    name = "Nasdaq"
    def __init__(self, px): self.px = px
    def quote(self, s):
        p = self.px[s]
        return {"symbol": s, "price": p, "bid": p * 0.9999, "ask": p * 1.0001, "status": "live", "source": "Nasdaq quote", "provider_time": "t"}


def test_merge_prefers_fresh_trade(tmp_path):
    from ql.db import DB
    from ql.data import Data
    from ql.stream import PriceStream
    st = PriceStream(Data(DB(str(tmp_path / "s.sqlite")), providers=[]))
    st._merge("AAA", 100.0, 99.9, 100.1, "live", "Nasdaq quote", "t")
    assert st.get("AAA")["price"] == 100.0 and st.get("AAA")["source"] == "Nasdaq quote"
    st._ws_msg(json.dumps({"type": "trade", "data": [{"s": "AAA", "p": 100.5, "t": time.time() * 1000, "v": 10},
                                                     {"s": "AAA", "p": 100.7, "t": time.time() * 1000 + 5, "v": 10}]}))
    q = st.get("AAA")
    assert q["price"] == 100.7 and q["source"] == "Finnhub trade stream" and q["bid"] == 99.9
    st.q["AAA"]["trade_at"] = st.q["AAA"]["nq_at"] = time.time() - 60
    assert st.get("AAA")["status"] == "stale"


def test_fast_engine_trades_on_z_and_beta(tmp_path, monkeypatch):
    import ql.live as live
    from ql.db import DB
    from ql.data import Data
    db = DB(str(tmp_path / "l.sqlite"))
    p = synth_panel()
    data = Data(db, providers=[FakeProvider(p)])
    data.ensure(["YYY", "XXX"])
    db.kv_set("latest_scan", {"asof": "x", "accepted": [{"y": "YYY", "x": "XXX", "sector": "T", "min_dollar_vol": 1e12}]})
    db.kv_set("sa_config", {"entry": 1.0})
    monkeypatch.setattr(live, "market_open", lambda: True)
    eng = live.LiveEngine(data, owner="t", log=lambda m: None)
    eng.streaming = True
    eng.prepare({**live.DEFAULT_CONFIG, "entry": 1.0})
    c = eng.ctx[("YYY", "XXX")]
    c["gate"] = True; c["band"] = 1.0; c["breakdown"] = False
    # push Y far above its hedge-implied level -> z >> band -> short spread
    px = {"YYY": c["last_close"]["YYY"] * 1.025, "XXX": c["last_close"]["XXX"]}
    for s in px:
        eng.stream._merge(s, px[s], px[s] * 0.9999, px[s] * 1.0001, "live", "Nasdaq quote", "t")
    eng.prep_at = time.time()
    snap = eng.poll()
    row = snap["pairs"][0]
    assert row["z"] > 1.0, row
    assert row["position"] == -1, (row.get("why_not"), row["z"])
    book = db.kv_get("sa_paper")              # saved immediately after the trade
    pos = book["positions"][0]
    assert pos["side"] == -1 and pos["qty_y"] < 0 < pos["qty_x"]
    wy, wx = 1 / (1 + c["beta"]), c["beta"] / (1 + c["beta"])
    assert abs(pos["qty_y"]) * pos["entry_y"] / (abs(pos["qty_x"]) * pos["entry_x"]) == pytest.approx(wy / wx, rel=0.01)
    assert book["trade_log"][-1]["fill_y"] == "bid" and book["trade_log"][-1]["fill_x"] == "ask"
    # converge: put Y exactly at the spread mean implied by beta -> z ~ 0 -> exit
    pxx = c["last_close"]["XXX"]
    pyy = float(np.exp(np.mean(c["hist"]) + c["beta"] * np.log(pxx)))
    for s, v in (("YYY", pyy), ("XXX", pxx)):
        eng.stream._merge(s, v, v * 0.9999, v * 1.0001, "live", "Nasdaq quote", "t")
    eng.prep_at = time.time()
    eng.poll()
    book = db.kv_get("sa_paper")
    assert not book["positions"] and book["closed"][-1]["exit_reason"].startswith("converged")
    assert eng.stream.hot == set() or eng.stream.hot <= {"YYY", "XXX"}
