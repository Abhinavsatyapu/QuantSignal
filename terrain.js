// Gamma Terrain + Ignition: live runtime. Read-only, paper-only. Never calls a broker.
// Inputs: the option chains the Zone Monitor already polls (OI, volume, mid, IV per strike) and
// Yahoo 1-minute bars. Every figure on the page traces to one of those; nothing is copied or invented.
"use strict";
const M = require("./terrain-math");
const store = require("./store");
const keyless = require("./keyless");
const { nyParts } = require("./oms/simbroker");

const YAHOO = process.env.YAHOO_BASE || "https://query1.finance.yahoo.com/v8/finance/chart/";
const S = {
  day: null,
  books: {},      // sym → { last, base930, morning, reads:[{mins,spot,terrain,loc,score,aboveKind,aboveDist}] }
  closes: {},     // sym → { day, spot, rows:[{K,net}] }  last poll 15:30–16:15 of the latest finished session
  gaps: {},       // sym → { open, prevClose, gap, at }
  avgVol: {},     // sym → { day, v }
  ign: {},        // day → sym → ignition record
  log: [],        // resolved ignitions (forward count)
  iv: {},         // sym → [{ day, front, mid, back, term }]
  errors: {},
  lastCycle: null, engineSince: null,
};
const bars = {};  // sym → { at, day, bars, pre, prevClose, open }  (memory only)
let ready = null, saving = false, dirty = false;

const slim = rows => rows.map(r => ({ K: r.K, net: Math.round(r.net) }));

function observe(chain) {
  try {
    if (!chain || !(chain.spot > 0) || !chain.symbol) return;
    const now = Date.now(), p = nyParts(now);
    const rows = M.ladderOf(chain, now);
    if (rows.length < 5) return;
    const flip = M.flipOf(chain, now);
    if (!p.trading) {
      // Weekend / holiday: refresh the map's latest book only; session state (gaps, 09:30 baseline, close file) stays.
      const b0 = S.books[chain.symbol] || (S.books[chain.symbol] = { reads: [] });
      b0.last = { mins: p.mins, at: new Date(now).toISOString(), spot: chain.spot, rows, flip: flip && flip.flip, netAtSpot: flip && flip.netAtSpot, source: chain.source };
      b0.expiries = M.expiriesOf(chain, now);
      dirty = true;
      return;
    }
    rollDay(p.day);
    const read = M.readTerrain(rows, chain.spot, flip);
    const b = S.books[chain.symbol] || (S.books[chain.symbol] = { reads: [] });
    const point = { mins: p.mins, at: new Date(now).toISOString(), spot: chain.spot, rows, flip: flip && flip.flip, netAtSpot: flip && flip.netAtSpot, source: chain.source };
    b.last = point;
    if (!b.morning) b.morning = { mins: p.mins, spot: chain.spot, rows: slim(rows), oi: M.oiMap(chain, now) };          // first poll of the day = after the morning OI file
    if (p.mins >= 570 && !b.base930) b.base930 = point;                                       // flow baseline
    let lid = null, floor = null;
    if (b.base930) { const f = M.flowOf(b.base930.rows, rows, chain.spot); lid = 0; floor = 0; for (const k of f.perK) { if (k.K > chain.spot) lid += k.nc; else if (k.K < chain.spot) floor += k.np; } }
    b.reads.push({ mins: p.mins, spot: chain.spot, net: flip && flip.netAtSpot, cw: read.callWall, pw: read.putWall, lid, floor, terrain: read.terrain, loc: read.loc, score: read.score, aboveKind: read.above && read.above.kind, aboveDist: read.aboveDist, flip: read.flip });
    if (b.reads.length > 120) b.reads.splice(0, b.reads.length - 120);
    if (p.mins >= 930 && p.mins <= 975) {
      const fl = b.base930 ? M.flowOf(b.base930.rows, rows, chain.spot).perK.map(k => ({ K: k.K, nc: k.nc, np: k.np })) : [];
      S.closes[chain.symbol] = { day: p.day, spot: chain.spot, rows: slim(rows), mins: p.mins, oi: M.oiMap(chain, now), flow: fl };
    }
    b.expiries = M.expiriesOf(chain, now);
    const iv = M.ivBuckets(chain, now);
    if (iv.front != null || iv.back != null) {
      const h = (S.iv[chain.symbol] || []).filter(x => x.day !== p.day);
      h.push({ day: p.day, ...iv }); S.iv[chain.symbol] = h.slice(-30);
    }
    dirty = true;
  } catch (e) { S.errors[chain && chain.symbol || "?"] = "terrain: " + e.message; }
}

function rollDay(day) {
  if (S.day === day) return;
  // New session: keep yesterday's close books, clear intraday state.
  for (const b of Object.values(S.books)) { b.base930 = null; b.morning = null; b.reads = []; }
  S.gaps = {};
  S.day = day;
  for (const d of Object.keys(S.ign).sort().slice(0, -40)) delete S.ign[d];
}

async function getJson(url) {
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (QuantSignal Terrain)", Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error("Yahoo HTTP " + r.status);
  return r.json();
}
function etMins(ms) { const p = nyParts(ms); return p.mins; }

// 1-minute bars incl. pre-market. Cached per symbol for `ttl` ms.
let yahooPause = 0;
async function minuteBars(sym, ttl) {
  const c = bars[sym], day = nyParts(Date.now()).day;
  if (c && c.day === day && Date.now() - c.at < ttl) return c;
  // Throttled by Yahoo: keep serving the last good bars (marked stale) instead of going blank.
  if (Date.now() < yahooPause) { if (c) return { ...c, stale: true }; throw new Error("Yahoo is rate-limiting; retrying shortly"); }
  let j;
  try { j = await getJson(YAHOO + encodeURIComponent(sym) + "?range=1d&interval=1m&includePrePost=true"); }
  catch (e) { if (/429/.test(e.message)) yahooPause = Date.now() + 90e3; if (c) return { ...c, stale: true }; throw e; }
  const r = j.chart && j.chart.result && j.chart.result[0];
  if (!r || !r.timestamp) throw new Error("no 1-minute bars");
  const q = r.indicators.quote[0];
  const all = r.timestamp.map((t, i) => ({ mins: etMins(t * 1000), open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] || 0 })).filter(b => b.close > 0);
  const reg = all.filter(b => b.mins >= 570 && b.mins < 960), pre = all.filter(b => b.mins < 570);
  const out = { at: Date.now(), day, bars: reg, pre, prevClose: r.meta && (r.meta.chartPreviousClose || r.meta.previousClose), open: reg[0] ? reg[0].open : null };
  bars[sym] = out;
  return out;
}

async function avgVolume(sym, day) {
  const c = S.avgVol[sym];
  if (c && c.day === day) return c.v;
  const ch = await keyless.chart(sym, "2y", "1d");
  const done = (ch.bars || []).filter(b => b.d < day && b.v > 0).slice(-20);
  const v = done.length >= 10 ? done.reduce((s, b) => s + b.v, 0) / done.length : null;
  S.avgVol[sym] = { day, v };
  return v;
}

async function pool(items, n, fn) {
  let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const x = items[i++]; try { await fn(x); } catch (e) { S.errors[x] = e.message; } } }));
}

function readAt(sym, mins) {
  const reads = (S.books[sym] && S.books[sym].reads) || [];
  let best = null; for (const r of reads) if (r.mins <= mins) best = r;
  return best || reads[0] || null;
}

async function cycle(log) {
  const now = Date.now(), p = nyParts(now);
  S.lastCycle = new Date(now).toISOString(); if (!S.engineSince) S.engineSince = S.lastCycle;
  if (!p.trading || p.mins < 570 || p.mins > 990) { await save(); return; }
  rollDay(p.day);
  const syms = Object.keys(S.books).filter(s => S.books[s].last && S.books[s].morning);
  const day = S.ign[p.day] || (S.ign[p.day] = {});
  // Before 10:31 every name is scanned for a push (bars every 3 min); after that only open ignitions are followed.
  const scan = p.mins <= M.PUSH_BY + 1 ? syms : Object.keys(day).filter(s => !day[s].forward || !day[s].forward.final);
  let spy = null;
  try { spy = await minuteBars("SPY", 55e3); } catch (e) { S.errors.SPY = e.message; }
  const spyAt = spy && spy.open > 0 ? m => { const b = spy.bars.filter(x => x.mins <= m).at(-1); return b ? (b.close / spy.open - 1) * 100 : null; } : null;
  await pool(scan, 4, async sym => {
    const mb = await minuteBars(sym, 55e3);
    if (mb.open > 0 && mb.prevClose > 0 && !S.gaps[sym]) S.gaps[sym] = { open: mb.open, prevClose: mb.prevClose, gap: (mb.open / mb.prevClose - 1) * 100 };
    let rec = day[sym];
    if (!rec) {
      const avg = await avgVolume(sym, p.day).catch(() => null);
      const push = M.findPush(mb.bars, mb.open, { avgVol: avg, spyAt });
      if (!push) return;
      const read = readAt(sym, push.mins);
      rec = day[sym] = { symbol: sym, day: p.day, open: mb.open, gap: S.gaps[sym] ? S.gaps[sym].gap : null, push: { ...push, open: mb.open }, terrainAtPush: read, decision: null, flow: null, verdict: "PENDING", forward: null };
      dirty = true;
    }
    if (!rec.decision && p.mins >= rec.push.mins + M.DECIDE_AFTER) {
      const at = rec.push.mins + M.DECIDE_AFTER;
      const bar = mb.bars.filter(b => b.mins <= at).at(-1);
      const book = S.books[sym];
      const flow = book && book.base930 && book.last ? M.flowOf(book.base930.rows, book.last.rows, book.last.spot) : null;
      const decision = bar ? { mins: at, px: bar.close, vwap: M.vwap(mb.bars, at) } : null;
      const terrainRead = book && book.last ? M.readTerrain(book.last.rows, rec.push.px, null) : null;
      const v = M.verdictOf(rec.push, decision, { ...(rec.terrainAtPush || {}), above: terrainRead && terrainRead.above, aboveDist: terrainRead && terrainRead.aboveDist, terrain: rec.terrainAtPush && rec.terrainAtPush.terrain }, flow);
      rec.decision = decision;
      rec.flow = flow && { custDelta: flow.custDelta, custGamma: flow.custGamma, custGammaAbove: flow.custGammaAbove, callsNet: flow.callsNet, putsNet: flow.putsNet, signed: flow.signed, asOf: book.last.mins };
      Object.assign(rec, v);
      rec.above = terrainRead && terrainRead.above ? { kind: terrainRead.above.kind, lo: terrainRead.above.lo, dist: terrainRead.aboveDist } : null;
      dirty = true;
    }
    if (rec.decision) {
      const after = mb.bars.filter(b => b.mins > rec.decision.mins && b.mins <= 955);
      if (after.length) {
        const last = after.at(-1), d0 = rec.decision.px;
        rec.forward = { since: (last.close / d0 - 1) * 100, mae: (Math.min(...after.map(b => b.low)) / d0 - 1) * 100, ext: (Math.max(...after.map(b => b.high)) / d0 - 1) * 100, asOf: last.mins, final: last.mins >= 955 };
        if (rec.forward.final && !rec.logged) {
          rec.logged = true;
          S.log.push({ day: rec.day, symbol: sym, verdict: rec.verdict, close: rec.forward.since, mae: rec.forward.mae, ext: rec.forward.ext, push: rec.push.pct, terrain: rec.terrainAtPush && rec.terrainAtPush.terrain });
        }
        dirty = true;
      }
    }
  });
  await save();
  if (log) log(`terrain: ${syms.length} books, ${Object.keys(day).length} ignitions today, ${S.log.length} logged`);
}

async function save() {
  if (!dirty || saving) return;
  saving = true; dirty = false;
  try {
    const books = {};
    for (const [k, b] of Object.entries(S.books)) books[k] = { last: b.last, base930: b.base930, morning: b.morning, reads: b.reads, expiries: b.expiries };
    await store.saveCache("terrain", { ...S, books }, Date.now());
  } catch (e) { S.errors.save = e.message; } finally { saving = false; }
}

async function start(log) {
  if (ready) return ready;
  ready = (async () => {
    try {
      const c = await store.loadCache();
      const d = c.terrain && c.terrain.data;
      if (d) { Object.assign(S, d, { errors: {} }); if (log) log("terrain: restored " + Object.keys(S.books).length + " books, " + S.log.length + " logged ignitions"); }
    } catch (e) { if (log) log("terrain store: " + e.message); }
    const tick = () => cycle(log).catch(e => log && log("terrain: " + e.message));
    setTimeout(tick, 20e3);
    setInterval(tick, 60e3).unref();                  // every 60 seconds
    const pull = () => require("./feed").pull().then(f => { const n = f && importState(f.terrain); if (n && log) log("terrain: " + n + " books from the GitHub feed"); }).catch(() => {});
    pull(); setInterval(pull, 90e3).unref();
  })();
  return ready;
}

// ---- page payload ----
function boardRow(sym) {
  const b = S.books[sym]; if (!b || !b.last) return null;
  const read = M.readTerrain(b.last.rows, b.last.spot, { flip: b.last.flip, netAtSpot: b.last.netAtSpot });
  const close = S.closes[sym] && S.closes[sym].day < S.day ? S.closes[sym] : null;
  const rw = close && b.morning ? M.rewriteOf(close.rows, b.morning.rows, b.morning.spot) : null;
  const g = S.gaps[sym] || null;
  const gross = b.last.rows.reduce((s, r) => s + Math.abs(r.net), 0);
  return {
    symbol: sym, spot: b.last.spot, at: b.last.at, terrain: read.terrain, loc: read.loc, score: read.score, flip: read.flip,
    gap: g ? g.gap : null, dislocated: g ? Math.abs(g.gap) >= M.DISLOCATED : false,
    above: read.above && { kind: read.above.kind, lo: read.above.lo, hi: read.above.hi, dist: read.aboveDist },
    below: read.below && { kind: read.below.kind, lo: read.below.lo, hi: read.below.hi, dist: read.belowDist },
    openAir: read.openAir, book: gross, rewrite: rw && rw.verdict, thin: gross < 1e6,
  };
}

function detail(sym) {
  const b = S.books[sym]; if (!b || !b.last) return null;
  const last = b.last;
  const read = M.readTerrain(last.rows, last.spot, { flip: last.flip, netAtSpot: last.netAtSpot });
  const flow = b.base930 ? M.flowOf(b.base930.rows, last.rows, last.spot) : null;
  const close = S.closes[sym] && S.closes[sym].day < S.day ? S.closes[sym] : null;
  const closeRead = close ? M.readTerrain(close.rows, close.spot, null) : null;
  const mb = bars[sym];
  const pre = mb && mb.pre ? blocks(mb.pre, 15) : [];
  return {
    symbol: sym, spot: last.spot, at: last.at, source: last.source, mins: last.mins,
    rows: last.rows.map(r => ({ K: r.K, net: r.net })), flowK: flow ? flow.perK : [],
    read: { ...read, features: read.features },
    flow: flow && { custDelta: flow.custDelta, custGamma: flow.custGamma, custGammaAbove: flow.custGammaAbove, callsNet: flow.callsNet, putsNet: flow.putsNet, signed: flow.signed, near: flow.near, since: b.base930.mins },
    tape: tapeOf(mb),
    rewrite: close && b.morning ? { ...M.rewriteOf(close.rows, b.morning.rows, b.morning.spot), closeDay: close.day, closeScore: closeRead && closeRead.score, closeFlip: closeRead && closeRead.flip } : null,
    pre, premarketNote: mb ? null : "1-minute bars load for a name once it is scanned or opened here.",
    iv: S.iv[sym] || [],
    reads: (b.reads || []).slice(-40),
  };
}
// Tick-rule tape: signed volume over the last 16 minutes vs the session's typical 16 minutes.
function tapeOf(mb) {
  if (!mb || !mb.bars || mb.bars.length < 3) return null;
  let last = mb.prevClose, sign = 0;
  const sig = mb.bars.map(b => { const s = last == null ? 0 : Math.sign(b.close - last); if (s) sign = s; last = b.close; return sign * (b.volume || 0); });
  const n = sig.length, w = 16, sig16 = sig.slice(-w).reduce((a, b) => a + b, 0);
  const wins = []; for (let i = w; i <= n; i += w) wins.push(Math.abs(sig.slice(i - w, i).reduce((a, b) => a + b, 0)));
  const typ = wins.length ? wins.reduce((a, b) => a + b, 0) / wins.length : null;
  return { to: mb.bars.at(-1).mins + 1, sig16, x16: typ ? Math.abs(sig16) / typ : null, sigDay: sig.reduce((a, b) => a + b, 0), vol: mb.bars.reduce((a, b) => a + (b.volume || 0), 0) };
}
function blocks(list, size) {
  const out = new Map();
  for (const x of list) { const k = Math.floor(x.mins / size) * size; const o = out.get(k) || { mins: k, low: Infinity, high: -Infinity, last: null, vol: 0 }; o.low = Math.min(o.low, x.low); o.high = Math.max(o.high, x.high); o.last = x.close; o.vol += x.volume || 0; out.set(k, o); }
  return [...out.values()];
}

async function snapshot(symbol) {
  const p = nyParts(Date.now());
  const sym = String(symbol || "").toUpperCase();
  if (sym) {
    // The ticker on screen: fresh option book and 1-minute bars every 60 s (bounded wait so the page never hangs).
    const zone = require("./zone");
    await Promise.race([zone.pollOne(sym).catch(e => { S.errors[sym] = "chain: " + e.message; }), new Promise(r => setTimeout(r, 12000))]);
    try { await minuteBars(sym, 50e3); } catch (e) { S.errors[sym] = e.message; }
  }
  const board = Object.keys(S.books).map(boardRow).filter(Boolean).sort((a, b) => Math.abs(b.gap || 0) - Math.abs(a.gap || 0) || b.book - a.book);
  const today = Object.values(S.ign[S.day] || {}).sort((a, b) => a.push.mins - b.push.mins);
  return {
    paper: true, orders: false, clock: p, day: S.day, engineSince: S.engineSince, lastCycle: S.lastCycle,
    rules: RULES, board, ignitions: today, forward: M.forwardCount(S.log), logged: S.log.length,
    logSpan: S.log.length ? [S.log[0].day, S.log.at(-1).day] : null,
    focus: sym ? detail(sym) : (board[0] ? detail(board[0].symbol) : null),
    errors: Object.entries(S.errors).slice(0, 20).map(([k, v]) => k + ": " + v),
  };
}

const RULES = "Terrain = per-strike dealer gamma from open interest (call $Γ − put $Γ, strikes ±15 %). VALLEY = dealers long gamma (pins), CREST = dealers short (amplifies). " +
  "AMPLIFIED = spot on a crest, below the flip, or local ±3 % score < −0.1; PINNED = spot in a valley or score > 0.3. " +
  "IGNITION = a 1-minute close ≥ +1.5 % from the open by 10:30 ET. Quality adds: above session VWAP, volume pace ≥ 1.2× normal, and ≥ 1 pp better than SPY over the same window. " +
  "DECISION = 30 min after the push. BUILT = customer Δ > 0 and customer Γ added at/above spot since 09:30 (volume signed by the strike's mid change). HELD = price keeps ≥ 75 % of the push and is above VWAP. " +
  "SETUP = AMPLIFIED + BUILT + HELD + quality. TRAP = a valley lid within 1 % above, or built but not held. UNSUPPORTED = no build. " +
  "Forward = decision price to 15:55 close, MAE and best extension. Nothing is a rule until a verdict has n ≥ 25 with median close > +0.75 % and ≥ 60 % up. Paper only. No orders.";

// Feed (GitHub Actions) copy: books computed in the feed job replace this host's copy when they are newer.
function exportState() {
  const books = {};
  for (const [k, b] of Object.entries(S.books)) books[k] = { last: b.last, base930: b.base930, morning: b.morning, reads: (b.reads || []).slice(-60), expiries: b.expiries };
  return { day: S.day, books, closes: S.closes, gaps: S.gaps, iv: S.iv, log: S.log };
}
function importState(f) {
  if (!f || !f.books) return 0;
  let n = 0;
  const t = x => x && x.last ? Date.parse(x.last.at) || 0 : 0;
  if (f.day && (!S.day || f.day > S.day)) rollDay(f.day);
  for (const [k, b] of Object.entries(f.books)) if (t(b) > t(S.books[k])) { S.books[k] = { ...(S.books[k] || {}), ...b, reads: b.reads || [] }; n++; }
  for (const [k, c] of Object.entries(f.closes || {})) if (!S.closes[k] || c.day > S.closes[k].day || (c.day === S.closes[k].day && c.mins > S.closes[k].mins)) S.closes[k] = c;
  for (const [k, g] of Object.entries(f.gaps || {})) if (!S.gaps[k]) S.gaps[k] = g;
  for (const [k, a] of Object.entries(f.iv || {})) if (!S.iv[k] || a.length > S.iv[k].length) S.iv[k] = a;
  if (Array.isArray(f.log) && f.log.length > S.log.length) S.log = f.log;
  if (n) dirty = true;
  return n;
}
module.exports = { start, observe, cycle, snapshot, minuteBars, exportState, importState, _S: S };
