// Tree — recursive-adds paper book on six tickers, gated by the QQQ daily state. Read-only, paper-only.
// Rules (ours, stated on the page; no figures copied from any other book):
//   Day gate: QQQ UP = prior close > EMA8 > EMA21, DOWN = prior close < EMA8 < EMA21, else MIXED.
//     LONG ticker-day: QQQ UP or MIXED and the ticker opened ABOVE its prior-day high.
//     SHORT ticker-day: QQQ DOWN and the ticker did NOT open above its prior-day high.
//   Entry: after 09:40, first close beyond the 09:30–09:40 range in the gated direction, with the
//     signed tape since 09:30 agreeing. One tree per ticker-day.
//   Adds: one unit each further 0.5 × swing in favour (swing = 20-session average daily range), max 3 units.
//   Exits (all units together): (1) trailing stop 1 swing from the best price (first stop no looser than the far side
//     of the opening range); (2) tape exit: the last 15 min traded ≥ 1.5× the session's average 15 min and at least
//     half of it was signed against the position; (3) 15:55.
//   Order-book exits are not possible without a Level-2 feed; the tape exit stands in for them.
"use strict";
const keyless = require("./keyless");
const store = require("./store");
const terrain = require("./terrain");
const { nyParts } = require("./oms/simbroker");

const TICKERS = (process.env.TREE_TICKERS || "MU,AMD,SNDK,NVDA,DELL,CRWD").split(",").map(s => s.trim().toUpperCase()).filter(Boolean);
const YAHOO = process.env.YAHOO_BASE || "https://query1.finance.yahoo.com/v8/finance/chart/";
const S = { live: {}, forward: [], shadow: [], replay: null, engineSince: null, lastCycle: null, errors: {} };
let ready = null;

const ema = (xs, n) => { const k = 2 / (n + 1); let e = null; for (const x of xs) e = e == null ? x : x * k + e * (1 - k); return e; };
function qqqState(daily, day) {
  const done = daily.filter(b => b.d < day && b.c > 0);
  if (done.length < 30) return null;
  const closes = done.map(b => b.c), c = closes.at(-1), e8 = ema(closes, 8), e21 = ema(closes, 21);
  return { close: c, e8, e21, asOf: done.at(-1).d, state: c > e8 && e8 > e21 ? "UP" : c < e8 && e8 < e21 ? "DOWN" : "MIXED" };
}
function swingBp(daily, day) {
  const done = daily.filter(b => b.d < day && b.h > 0 && b.l > 0 && b.c > 0).slice(-20);
  return done.length >= 10 ? done.reduce((s, b) => s + (b.h - b.l) / b.c * 1e4, 0) / done.length : null;
}
function gateOf(q, open, priorHigh) {
  if (!q || !(open > 0) || !(priorHigh > 0)) return { side: null, why: "missing QQQ state or the open / prior high" };
  const above = open > priorHigh;
  if (q.state === "DOWN") return above ? { side: null, why: `QQQ DOWN: shorts only, but opened ${open.toFixed(2)} above the prior high ${priorHigh.toFixed(2)}` } : { side: "SHORT", why: `QQQ DOWN and opened ${open.toFixed(2)} at or under the prior high ${priorHigh.toFixed(2)}` };
  return above ? { side: "LONG", why: `QQQ ${q.state} and opened ${open.toFixed(2)} above the prior high ${priorHigh.toFixed(2)}` } : { side: null, why: `QQQ ${q.state}: no shorts · opened ${open.toFixed(2)} at or under the prior high ${priorHigh.toFixed(2)}: no longs` };
}

// Walk one session's bars (1- or 5-minute). Returns the tree or null.
function simulate(bars, side, swing, step) {
  if (!side || !(swing > 0) || bars.length < 3) return null;
  const dir = side === "LONG" ? 1 : -1, sw = swing / 1e4;
  const or = bars.filter(b => b.mins < 580);
  if (!or.length) return null;
  const orHi = Math.max(...or.map(b => b.high)), orLo = Math.min(...or.map(b => b.low));
  let last = null, sign = 0, cumSig = 0, vols = 0, n = 0;
  const sig = [];
  for (const b of bars) { const s = last == null ? 0 : Math.sign(b.close - last); if (s) sign = s; last = b.close; sig.push(sign * (b.volume || 0)); }
  let units = [], best = null, stop = null, exit = null, why = null;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]; cumSig += sig[i]; vols += b.volume || 0; n++;
    if (b.mins < 580) continue;
    if (!units.length) {
      if (b.mins >= 955) break;
      const trig = dir > 0 ? b.close > orHi : b.close < orLo;
      if (trig && Math.sign(cumSig) === dir) { units.push({ px: b.close, mins: b.mins }); best = b.close; stop = dir > 0 ? Math.max(orLo, b.close * (1 - sw)) : Math.min(orHi, b.close * (1 + sw)); }
      continue;
    }
    // exits first, on this bar
    const hitStop = dir > 0 ? b.low <= stop : b.high >= stop;
    const k = Math.max(1, Math.round(15 / step)), w = sig.slice(Math.max(0, i - k + 1), i + 1).reduce((a, x) => a + x, 0);
    const avg15 = vols / n * k, wVol = bars.slice(Math.max(0, i - k + 1), i + 1).reduce((a, x) => a + (x.volume || 0), 0);
    const tape = Math.sign(w) === -dir && wVol >= 1.5 * avg15 && Math.abs(w) >= 0.5 * wVol;   // heavy window, mostly against us
    if (hitStop) { exit = { px: stop, mins: b.mins }; why = "stop"; break; }
    if (tape) { exit = { px: b.close, mins: b.mins }; why = "tape against"; break; }
    if (b.mins >= 955) { exit = { px: b.close, mins: b.mins }; why = "15:55"; break; }
    best = dir > 0 ? Math.max(best, b.high) : Math.min(best, b.low);
    stop = dir > 0 ? Math.max(stop, best * (1 - sw)) : Math.min(stop, best * (1 + sw));
    const lastAdd = units.at(-1).px;
    if (units.length < 3 && (dir > 0 ? b.close >= lastAdd * (1 + sw / 2) : b.close <= lastAdd * (1 - sw / 2))) units.push({ px: b.close, mins: b.mins });
  }
  if (!units.length) return null;
  const open = !exit;
  const px = exit ? exit.px : bars.at(-1).close;
  const per = units.map(u => (px / u.px - 1) * 1e4 * dir);
  return { side, units: units.length, entries: units, exit: exit || { px, mins: bars.at(-1).mins }, why: why || "open", open, bp: per.reduce((a, b) => a + b, 0), perUnit: per };
}

async function daily(sym) { const ch = await keyless.chart(sym, "2y", "1d"); return ch.bars || []; }

async function cycle(log) {
  const p = nyParts(Date.now());
  S.lastCycle = new Date().toISOString(); if (!S.engineSince) S.engineSince = S.lastCycle;
  if (!p.trading || p.mins < 570) return save();
  let q = null;
  try { q = qqqState(await daily("QQQ"), p.day); } catch (e) { S.errors.QQQ = e.message; }
  const live = { day: p.day, qqq: q, rows: [], through: Math.min(p.mins, 959) };
  for (const sym of TICKERS) {
    try {
      const [d, mb] = await Promise.all([daily(sym), terrain.minuteBars(sym, 110e3)]);
      const prior = d.filter(b => b.d < p.day).at(-1);
      const gate = gateOf(q, mb.open, prior && prior.h);
      const swing = swingBp(d, p.day);
      const ivh = (terrain._S.iv[sym] || []).filter(x => x.front != null);
      const ivDial = ivh.length >= 5 ? ivh.at(-1).front / (ivh.slice(-20).reduce((s, x) => s + x.front, 0) / Math.min(20, ivh.length)) : null;
      const book = terrain._S.books[sym] && terrain._S.books[sym].reads && terrain._S.books[sym].reads[0];
      const shadowSide = gate.side || (mb.open > (prior && prior.h) ? "LONG" : "SHORT");
      const tree = simulate(mb.bars, gate.side, swing, 1);
      const shadow = gate.side ? null : simulate(mb.bars, shadowSide, swing, 1);
      const last = mb.bars.at(-1);
      live.rows.push({ symbol: sym, gate: gate.side || "OFF", why: gate.why, open: mb.open, priorHigh: prior && prior.h, last: last && last.close,
        dayBp: last && mb.prevClose ? (last.close / mb.prevClose - 1) * 1e4 : null, swing, ivDial, dealerScore: book ? book.score : null, tree, shadow, shadowSide });
      if (p.mins >= 956) {
        for (const [list, t] of [[S.forward, tree], [S.shadow, shadow]]) if (t && !list.some(x => x.day === p.day && x.symbol === sym)) list.push({ day: p.day, symbol: sym, side: t.side, units: t.units, bp: t.bp, why: t.why });
      }
    } catch (e) { S.errors[sym] = e.message; }
  }
  S.live = live;
  if (!S.replay || S.replay.day !== p.day) await replay(p.day, q).catch(e => { S.errors.replay = e.message; });
  await save();
  if (log) log(`tree: ${live.rows.filter(r => r.tree).length} trees today, ${S.forward.length} forward trades logged`);
}

// Replay on 5-minute bars over the prior ~20 sessions (Yahoo keeps 5-minute bars for about a month).
async function replay(day, qNow) {
  const qd = await daily("QQQ");
  const out = { day, gated: [], shadow: [] };
  for (const sym of TICKERS) {
    const r = await fetch(YAHOO + encodeURIComponent(sym) + "?range=1mo&interval=5m&includePrePost=false", { headers: { "User-Agent": "Mozilla/5.0 (QuantSignal Tree)" }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(sym + " 5m HTTP " + r.status);
    const j = await r.json(), res = j.chart.result[0], qq = res.indicators.quote[0];
    const bars = res.timestamp.map((t, i) => { const p = nyParts(t * 1000); return { day: p.day, mins: p.mins, open: qq.open[i], high: qq.high[i], low: qq.low[i], close: qq.close[i], volume: qq.volume[i] || 0 }; }).filter(b => b.close > 0 && b.mins >= 570 && b.mins < 960 && b.day < day);
    const d = await daily(sym);
    for (const sd of [...new Set(bars.map(b => b.day))]) {
      const sb = bars.filter(b => b.day === sd); const prior = d.filter(b => b.d < sd).at(-1);
      const q = qqqState(qd, sd), gate = gateOf(q, sb[0].open, prior && prior.h), swing = swingBp(d, sd);
      const t = simulate(sb, gate.side, swing, 5);
      if (t && !t.open) out.gated.push({ day: sd, symbol: sym, side: t.side, units: t.units, bp: t.bp });
      if (!gate.side) { const sh = simulate(sb, sb[0].open > (prior && prior.h) ? "LONG" : "SHORT", swing, 5); if (sh && !sh.open) out.shadow.push({ day: sd, symbol: sym, side: sh.side, units: sh.units, bp: sh.bp }); }
    }
  }
  S.replay = out;
}

function record(name, xs) {
  if (!xs.length) return { name, sessions: null, days: 0, trades: 0 };
  const days = [...new Set(xs.map(x => x.day))].sort();
  const bySession = days.map(d => xs.filter(x => x.day === d).reduce((s, x) => s + x.bp, 0));
  const units = xs.reduce((s, x) => s + x.units, 0), total = xs.reduce((s, x) => s + x.bp, 0);
  return { name, sessions: [days[0], days.at(-1)], days: days.length, trades: xs.length, won: xs.filter(x => x.bp > 0).length / xs.length * 100, units, bpUnit: units ? total / units : null, total, worst: Math.min(...bySession) };
}

async function save() { try { await store.saveCache("tree", { forward: S.forward, shadow: S.shadow, engineSince: S.engineSince }, Date.now()); } catch {} }
async function start(log) {
  if (ready) return ready;
  ready = (async () => {
    try { const c = await store.loadCache(); const d = c.tree && c.tree.data; if (d) { S.forward = d.forward || []; S.shadow = d.shadow || []; S.engineSince = d.engineSince || null; } } catch {}
    const tick = () => cycle(log).catch(e => log && log("tree: " + e.message));
    setTimeout(tick, 60e3); setInterval(tick, 2 * 60e3).unref();
  })();
  return ready;
}
function snapshot() {
  const split = (xs, side) => xs.filter(x => x.side === side);
  const r = S.replay || { gated: [], shadow: [] };
  return {
    paper: true, orders: false, tickers: TICKERS, live: S.live, engineSince: S.engineSince, lastCycle: S.lastCycle, errors: Object.entries(S.errors).map(([k, v]) => k + ": " + v),
    record: [
      record("LONGS · FORWARD (gated)", split(S.forward, "LONG")), record("SHORTS · FORWARD (gated)", split(S.forward, "SHORT")),
      record("longs · forward, outside the gate (shadow)", split(S.shadow, "LONG")), record("shorts · forward, outside the gate (shadow)", split(S.shadow, "SHORT")),
      record("longs · 5-min replay, prior sessions (gated)", split(r.gated, "LONG")), record("shorts · 5-min replay, prior sessions (gated)", split(r.gated, "SHORT")),
      record("longs · 5-min replay, outside the gate (shadow)", split(r.shadow, "LONG")), record("shorts · 5-min replay, outside the gate (shadow)", split(r.shadow, "SHORT")),
    ],
    bar: "A side counts only on FORWARD rows: at 30 forward trades it needs ≥ +30 bp a unit and no session worse than −600 bp. Replays are context, not proof.",
  };
}
module.exports = { start, cycle, snapshot, _test: { simulate, qqqState, gateOf, swingBp } };
