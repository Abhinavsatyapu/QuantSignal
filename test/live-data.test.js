"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const m = require("../portal-math");
const k = require("../keyless");
const portal = require("../portal-live");
const { econ } = require("../zone")._test;
const { nyParts } = require("../oms/simbroker");
const { expiryOpen } = require("../planner-chain");
const news = require("../news-feeds");

function bars(n, volOf) {
  return Array.from({ length: n }, (_, i) => ({ d: "2026-01-" + String(i + 1).padStart(2, "0"), o: 100, h: 101, l: 99, c: 100 + i * 0.1, v: volOf(i) }));
}

test("RVOL and velocity use the last completed session when the newest bar has no volume", () => {
  const b = bars(25, i => i === 24 ? 0 : (i === 23 ? 3000 : 1000));
  assert.ok(m.rvol(b) > 2);
  assert.equal(m.flowVelocity(b), (3000 / 1000 - 1) * 100);
  const flat = bars(25, i => i === 24 ? 0 : 1000);
  assert.equal(m.flowVelocity(flat), 0);
  assert.equal(m.rvol(flat), 1);
});

test("call wall stays at or above spot and put wall at or below it", () => {
  const g = m.gexOf({
    symbol: "IWM", spot: 275, expiry: Date.now() + 10 * 864e5,
    calls: [{ strike: 275, oi: 900, iv: 0.25, vol: 10, bid: 1, ask: 1.2 }, { strike: 280, oi: 100, iv: 0.25, vol: 4, bid: 0.4, ask: 0.5 }],
    puts: [{ strike: 276, oi: 800, iv: 0.25, vol: 10, bid: 2, ask: 2.2 }, { strike: 270, oi: 200, iv: 0.25, vol: 4, bid: 1, ask: 1.1 }],
  });
  assert.ok(g.callWall >= g.spot);
  assert.ok(g.putWall <= g.spot);
  assert.ok(g.callWall > g.putWall);
  assert.equal(typeof g.gexNotional, "number");
  assert.ok(g.putPremium > 0);
});

test("Cboe VIX history CSV becomes dated bars", () => {
  const bars = k._parseCboe("DATE,OPEN,HIGH,LOW,CLOSE\n12/03/2026,16.1,17.2,15.8,16.4\n12/04/2026,16.4,18.0,16.2,17.5\n");
  assert.equal(bars.at(-1).d, "2026-12-04");
  assert.equal(bars.at(-1).c, 17.5);
  assert.equal(bars[0].d, "2026-12-03");
});

test("the calendar is date-driven: after Friday's session, FOMC Dec 9 and CPI Dec 10 are ahead and NFP is not today", () => {
  const rows = econ(Date.parse("2026-12-04T21:00:00Z"));
  assert.equal(rows.some(e => e.inDays === 0 && /payroll|NFP/i.test(e.name) && e.upcoming), false);
  const fomc = rows.find(e => e.name === "FOMC decision");
  const cpi = rows.find(e => e.name === "CPI");
  assert.equal(fomc.date, "2026-12-09");
  assert.equal(cpi.date, "2026-12-10");
  assert.equal(fomc.upcoming, true);
  assert.ok(fomc.inDays > 0 && cpi.inDays > 0);
});

test("NYSE clock is closed on Saturday and on the Christmas holiday", () => {
  assert.equal(nyParts(Date.parse("2026-12-05T15:00:00Z")).regular, false);
  assert.equal(nyParts(Date.parse("2026-12-25T15:00:00Z")).regular, false);
  assert.equal(nyParts(Date.parse("2026-12-04T15:00:00Z")).regular, true);
});

test("an expiry dated yesterday is not the default chain expiry", () => {
  assert.equal(expiryOpen("2026-12-03", Date.parse("2026-12-04T15:00:00Z")), false);
  assert.equal(expiryOpen("2026-12-11", Date.parse("2026-12-04T15:00:00Z")), true);
});

test("portal assembly carries session date, EMA, day percent, and a paper size", () => {
  const series = bars(220, () => 1000);
  const bar = { SPY: series, XLK: series, XLF: series };
  const built = portal._assemble({
    bar, price: { SPY: series.at(-1).c, XLK: series.at(-1).c },
    chains: [], gex: [], gexBy: {},
    fear: { score: 40, rating: "Neutral", source: "test" },
    curve: { y2: 4, y10: 4.2, asOf: "2026-12-04", source: "test" },
    fredHy: { id: "BAMLH0A0HYM2", rows: [{ d: "2026-12-02", v: 3.1 }], asOf: "2026-12-02", source: "FRED CSV" },
    fredCpi: { id: "CPIAUCSL", rows: Array.from({ length: 14 }, (_, i) => ({ d: "2025-" + String(i + 1).padStart(2, "0") + "-01", v: 300 + i })), asOf: "2026-02-01" },
    fredM2: { id: "M2SL", rows: Array.from({ length: 14 }, (_, i) => ({ d: "2025-" + String(i + 1).padStart(2, "0") + "-01", v: 21000 + i })), asOf: "2026-02-01" },
    prior: {}, chartErrors: [], optErrors: [],
  });
  assert.equal(built.session.sessionDate, series.at(-1).d);
  assert.ok(built.quants.some(q => q.symbol === "XLK" && q.e50 > 0));
  assert.equal(typeof built.pnl.find(r => r.symbol === "XLK").day, "number");
  assert.ok(built.pnlTotal.names >= 1);
  assert.ok(built.plan.find(r => r.symbol === "XLK").size.shares > 0);
  assert.match(built.sources.fred, /CPIAUCSL/);
  assert.ok(built.blocks.find(b => b.id === "inflation").value != null);
});

test("news feeds cover stocks and macro without Google News", () => {
  const cats = new Set(news.FEEDS.map(f => f.category));
  assert.ok(cats.has("stocks") && cats.has("macro") && cats.has("crypto"));
  assert.ok(news.FEEDS.every(f => f.url.startsWith("https://")));
});
