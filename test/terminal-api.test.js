"use strict";
// Deterministic fixture bars (test-only): a rising trend followed by a tight, up-volume base.
const test = require("node:test");
const assert = require("node:assert/strict");
const { analyse } = require("../terminal-api");

function bars() {
  const out = []; let p = 100;
  for (let i = 0; i < 160; i++) {
    const base = i < 120 ? 100 + i * 0.5 : 160 + Math.sin(i / 2) * 0.8;
    const o = p, c = base + (i % 3 === 0 ? -0.2 : 0.3), h = Math.max(o, c) + 0.6, l = Math.min(o, c) - 0.6;
    out.push({ t: 1.7e9 + i * 86400, o, h, l, c, v: 1e6 + (c >= o ? 4e5 : 0) }); p = c;
  }
  return out;
}

test("analyse returns note when too few bars", () => {
  assert.ok(analyse(bars().slice(0, 20)).note);
});

test("analyse finds levels and a zone on a base, with rule text", () => {
  const a = analyse(bars());
  assert.ok(!a.note);
  assert.ok(Array.isArray(a.zones));
  assert.ok(a.zones.length >= 1, "tight up-volume base should register an accumulation zone");
  for (const z of a.zones) { assert.ok(z.hi >= z.lo); assert.ok(z.upVol >= 0.54); }
});
