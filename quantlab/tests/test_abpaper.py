"""Forward paper trading for Strategy A vs B: orders queue while the market is
closed, fill at the quote (ask for buys, bid for sells) once it opens, and the
book's P&L reconciles: equity - start = realized + unrealized - borrow."""
import time
import pytest
from conftest import synth_panel, FakeProvider
from test_api import client, login  # noqa: F401


def _quotes(data, panel, bump=1.0):
    def q(sym, max_age=60):
        px = float(panel["close"][sym].iloc[-1]) * bump
        return {"symbol": sym, "price": px, "bid": px * 0.9998, "ask": px * 1.0002, "status": "live", "source": "test", "provider_time": "now"}
    data.quote = q


def test_ab_paper_flow(client, monkeypatch):  # noqa: F811
    c, app = client
    login(c)
    import ql.abpaper as abm
    import ql.app as appmod
    data = app.state.data
    p = synth_panel()
    assert c.post("/api/backtest", json={"strategy": "A", "y": "YYY", "x": "XXX"}).status_code == 200   # loads bars
    for _ in range(100):
        time.sleep(0.1)
        if data.bars("YYY").shape[0]:
            break
    monkeypatch.setattr(abm, "market_open", lambda: False)
    monkeypatch.setattr(appmod, "market_open", lambda: False)
    # on the synthetic panel both A (pair) and G (long/short) hold positions at the last close
    r = c.post("/api/abpaper/start", json={"a": "A", "b": "G", "y": "YYY", "x": "XXX", "capital": 50000})
    assert r.status_code == 200, r.text
    run = r.json()
    rid = run["id"]
    bkB = run["books"]["B"]
    assert bkB["pending"] is not None, "closed market: signal must queue as a pending order"
    assert all(q == 0 for q in bkB["qty"].values())
    assert run["marks"]["YYY"]["status"] == "last close"

    # market opens -> pending order fills at the quote
    _quotes(data, p)
    monkeypatch.setattr(abm, "market_open", lambda: True)
    app.state.live.ab.poll_all(force=True)
    run = next(x for x in c.get("/api/abpaper?refresh=0").json()["runs"] if x["id"] == rid)
    bkB = run["books"]["B"]
    assert bkB["pending"] is None and bkB["trades"], "order should have filled"
    for f in bkB["trades"][-1]["fills"]:
        assert f["fill"] == ("ask" if f["side"] == "BUY" else "bid")
    # price moves 2% -> P&L reconciles
    _quotes(data, p, bump=1.02)
    app.state.live.ab.poll_all(force=True)
    run = next(x for x in c.get("/api/abpaper?refresh=0").json()["runs"] if x["id"] == rid)
    for lab in ("A", "B"):
        b = run["books"][lab]
        assert b["pnl"] == pytest.approx(b["realized"] + b["unrealized"] - b["borrow"], abs=0.05)
    assert run["books"]["B"]["unrealized"] != 0

    # stop -> flattens at the quote, then stopped
    assert c.post(f"/api/abpaper/{rid}/stop").status_code == 200
    run = next(x for x in c.get("/api/abpaper?refresh=0").json()["runs"] if x["id"] == rid)
    assert run["status"] == "stopped"
    assert all(abs(q) < 1e-9 for q in run["books"]["B"]["qty"].values())
    b = run["books"]["B"]
    assert b["pnl"] == pytest.approx(b["realized"] - b["borrow"], abs=0.05)
    assert c.delete(f"/api/abpaper/{rid}").status_code == 200
    assert c.get("/api/abpaper?refresh=0").json()["runs"] == []


def test_walkforward_short_range(panel):
    from ql import engine, backtest as bt
    end = str(panel["close"].index[-1].date())
    start = str(panel["close"].index[-60].date())
    r = engine.walk_forward(panel, "A", ["YYY", "XXX"], start, end, 100000, bt.Costs(), 504, 126, max_combos=4)
    assert r["ok"], r.get("error")
    assert r["folds"][0]["test"][0] >= start
