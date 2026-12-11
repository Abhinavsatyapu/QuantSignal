const test = require("node:test"), assert = require("node:assert");
const p = require("../parity-api");
test("RSI(2) series bounds and stage rule", () => {
  const c = Array.from({ length: 260 }, (_, i) => 100 + i * 0.5 + Math.sin(i) * 2), spy = Array.from({ length: 260 }, (_, i) => 100 + i * 0.2);
  const r = p._test.rsiSeries(c, 2).filter(v => v != null); assert.ok(r.every(v => v >= 0 && v <= 100));
  assert.strictEqual(p._test.stageAt(c, spy, 259), "Expansion");
  const d = c.map((v, i) => 300 - i * 0.6); assert.strictEqual(p._test.stageAt(d, spy, 259), "Decline");
});
test("every strategy has conditions and an exit", () => { for (const s of p.STRATS) { assert.ok(s.conds.length >= 2); assert.strictEqual(typeof s.exit, "function"); } });
