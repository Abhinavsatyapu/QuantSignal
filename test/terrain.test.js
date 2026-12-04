"use strict";
const test = require("node:test");
const assert = require("node:assert");
const M = require("../terrain-math");
const now = Date.parse("2026-12-07T15:00:00Z");
function chain(spot, oi) {
  const legs = [];
  for (const [K, c, p] of oi) {
    legs.push({ cp: "C", K, expIso: "2026-12-11", oi: c, vol: 0, mid: 1, iv: 0.4 });
    legs.push({ cp: "P", K, expIso: "2026-12-11", oi: p, vol: 0, mid: 1, iv: 0.4 });
  }
  return { symbol: "X", spot, legs };
}
test("valley under spot, crest above, terrain read", () => {
  const ch = chain(100, [[94, 10, 10], [96, 10, 10], [98, 5000, 100], [100, 6000, 100], [102, 100, 4000], [104, 100, 5000], [106, 10, 10]]);
  const rows = M.ladderOf(ch, now);
  const r = M.readTerrain(rows, 100, M.flipOf(ch, now));
  assert.equal(r.loc, "IN A VALLEY");
  assert.equal(r.above.kind, "CREST");
  assert.ok(r.aboveDist > 0 && r.aboveDist < 3);
  assert.ok(r.flip > 100 && r.flip < 103, "flip between valley and crest: " + r.flip);
});
test("crest at spot is AMPLIFIED", () => {
  const ch = chain(100, [[98, 100, 3000], [100, 100, 6000], [102, 100, 3000], [110, 5000, 10]]);
  const r = M.readTerrain(M.ladderOf(ch, now), 100, M.flipOf(ch, now));
  assert.equal(r.loc, "ON A CREST");
  assert.equal(r.terrain, "AMPLIFIED");
});
test("flow signs added volume by mid change", () => {
  const base = [{ K: 100, cv: 100, pv: 100, cm: 1.0, pm: 1.0, cd: 0.5, pd: -0.5, cg: 0.05, pg: 0.05 }];
  const nowRows = [{ K: 100, cv: 600, pv: 300, cm: 1.4, pm: 0.8, cd: 0.5, pd: -0.5, cg: 0.05, pg: 0.05 }];
  const f = M.flowOf(base, nowRows, 100);
  assert.equal(f.callsNet, 500); assert.equal(f.putsNet, -200);
  assert.ok(f.custDelta > 0 && f.custGamma > 0);
});
test("push needs +1.5 % by 10:30 and reports VWAP/pace/rel", () => {
  const bars = []; for (let m = 570; m <= 640; m++) { const px = 100 + (m - 570) * 0.05; bars.push({ mins: m, open: px, high: px + 0.02, low: px - 0.02, close: px, volume: 10000 }); }
  const p = M.findPush(bars, 100, { avgVol: 1e6, spyAt: () => 0.2 });
  assert.ok(p.mins === 600 || p.mins === 601); assert.ok(p.aboveVwap); assert.ok(p.pace > 1); assert.ok(p.rel > 1.2 && p.rel < 1.4);
  assert.equal(M.findPush(bars.map(b => ({ ...b, close: 100.5 })), 100, {}), null);
});
test("verdicts and rewrite", () => {
  const push = { px: 101.5, open: 100, aboveVwap: true, pace: 2, rel: 2 };
  const v = M.verdictOf(push, { px: 101.8, vwap: 100.9 }, { terrain: "AMPLIFIED" }, { custDelta: 1, custGammaAbove: 1 });
  assert.equal(v.verdict, "SETUP");
  assert.equal(M.verdictOf(push, { px: 101.8, vwap: 100.9 }, { terrain: "AMPLIFIED" }, { custDelta: -1, custGammaAbove: 1 }).verdict, "UNSUPPORTED");
  assert.equal(M.verdictOf(push, { px: 101.8 }, { terrain: "AMPLIFIED", above: { kind: "VALLEY" }, aboveDist: 0.5 }, { custDelta: 1, custGammaAbove: 1 }).verdict, "TRAP");
  assert.equal(M.rewriteOf([{ K: 100, net: 10 }], [{ K: 100, net: 1 }], 100).verdict, "VALLEY GONE");
  assert.equal(M.rewriteOf([{ K: 100, net: 10 }], [{ K: 100, net: 9 }], 100).verdict, "VALLEY KEPT");
  const fc = M.forwardCount([{ day: "a", verdict: "SETUP", close: 1, mae: -1, ext: 2 }, { day: "b", verdict: "SETUP", close: -1, mae: -2, ext: 1 }]);
  assert.equal(fc[0].n, 2); assert.equal(fc[0].up, 50); assert.equal(fc[0].rule, false);
});
test("tree: gate, entry on range break, adds, stop", () => {
  const T = require("../tree")._test;
  assert.equal(T.gateOf({ state: "MIXED" }, 105, 100).side, "LONG");
  assert.equal(T.gateOf({ state: "MIXED" }, 99, 100).side, null);
  assert.equal(T.gateOf({ state: "DOWN" }, 99, 100).side, "SHORT");
  const bars = []; let px = 100;
  for (let m = 570; m < 960; m++) { px = m < 580 ? 100 + (m % 2) * 0.1 : m < 700 ? px * 1.0008 : px * 0.9985; bars.push({ mins: m, open: px, high: px * 1.0005, low: px * 0.9995, close: px, volume: 1000 }); }
  const t = T.simulate(bars, "LONG", 150, 1);
  assert.ok(t && t.units >= 2, "adds happened"); assert.equal(t.why === "stop" || t.why === "tape against", true); assert.ok(t.bp > 0);
});
