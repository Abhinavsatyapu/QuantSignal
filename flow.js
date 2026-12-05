// RVOL & Order Flow + Wall & Floor. Read-only, paper-only.
// Inputs: Yahoo 1-minute bars (today) and 5-minute bars (prior ~20 sessions), plus the option books the
// terrain engine keeps from the chain monitor. Tape side is the tick rule on 1-minute closes; there is no
// public Level-2 feed here, so order-book imbalance (OFI) and bid/offer refill are NOT computed.
"use strict";
const terrain = require("./terrain");
const M = require("./terrain-math");
const books = require("./books");
const { nyParts } = require("./oms/simbroker");

const YAHOO = process.env.YAHOO_BASE || "https://query1.finance.yahoo.com/v8/finance/chart/";
const GATE = { rvol5: 2, z5: 2, confirm1: 1.5, stack: 1.3 };
const hist = {};    // sym → { day, slots: Map(slot → {mean, sd, n}), pdh, pdl, pdc, avgDay, err }
let scan = { at: null, rows: [], errors: {} }, running = null;

async function getJson(url) {
  const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (QuantSignal Flow)", Accept: "application/json" }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error("Yahoo HTTP " + r.status);
  return r.json();
}
const etMins = ms => nyParts(ms).mins;
const etDay = ms => nyParts(ms).day;

// Prior sessions' 5-minute bars → same-slot volume stats, prior-day high/low/close, average day volume.
async function history(sym, day) {
  const h = hist[sym];
  if (h && h.day === day) return h;
  const j = await getJson(YAHOO + encodeURIComponent(sym) + "?range=1mo&interval=5m&includePrePost=false");
  const r = j.chart && j.chart.result && j.chart.result[0];
  if (!r || !r.timestamp) throw new Error("no 5-minute history");
  const q = r.indicators.quote[0];
  const bars = r.timestamp.map((t, i) => ({ day: etDay(t * 1000), mins: etMins(t * 1000), high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] || 0 }))
    .filter(b => b.close > 0 && b.mins >= 570 && b.mins < 960 && b.day < day);
  const days = [...new Set(bars.map(b => b.day))].sort().slice(-20);
  const keep = new Set(days), bySlot = new Map(), byDay = new Map();
  for (const b of bars) {
    if (!keep.has(b.day)) continue;
    (bySlot.get(b.mins) || bySlot.set(b.mins, []).get(b.mins)).push(b.volume);
    const d = byDay.get(b.day) || { v: 0, hi: -Infinity, lo: Infinity, c: null };
    d.v += b.volume; d.hi = Math.max(d.hi, b.high); d.lo = Math.min(d.lo, b.low); d.c = b.close; byDay.set(b.day, d);
  }
  const slots = new Map();
  for (const [m, vs] of bySlot) { const mean = vs.reduce((a, b) => a + b, 0) / vs.length; const sd = Math.sqrt(vs.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, vs.length - 1)); slots.set(m, { mean, sd, n: vs.length }); }
  const last = byDay.get(days.at(-1));
  const out = { day, slots, sessions: days.length, pdh: last && last.hi, pdl: last && last.lo, pdc: last && last.c, avgDay: days.length ? [...byDay.values()].reduce((a, d) => a + d.v, 0) / byDay.size : null };
  hist[sym] = out;
  return out;
}

// Tick rule: a 1-minute bar's volume is signed by its close vs the prior close (flat carries the last sign).
function signed(bars, prevClose) {
  let last = prevClose, sign = 0;
  return bars.map(b => { const s = last == null ? 0 : Math.sign(b.close - last); if (s) sign = s; last = b.close; return { ...b, sig: sign * (b.volume || 0) }; });
}
function fives(bars1) {
  const out = new Map();
  for (const b of bars1) {
    const k = Math.floor(b.mins / 5) * 5;
    const o = out.get(k) || { mins: k, open: b.open, high: -Infinity, low: Infinity, close: null, volume: 0, sig: 0, n: 0 };
    o.high = Math.max(o.high, b.high); o.low = Math.min(o.low, b.low); o.close = b.close; o.volume += b.volume || 0; o.sig += b.sig || 0; o.n++;
    out.set(k, o);
  }
  return [...out.values()].sort((a, b) => a.mins - b.mins);
}
const read = (sig, dp) => sig > 0 && dp > 0 ? "buyers lifting, price up — demand" : sig < 0 && dp < 0 ? "sellers hitting, price down — supply"
  : sig > 0 ? "buying absorbed — supply resting above" : sig < 0 ? "selling absorbed — demand resting below" : "flat";

// Order-flow view for one name.
function orderflow(sym, mb, h, nowMins) {
  const b1 = signed(mb.bars, mb.prevClose);
  const done = b1.filter(b => b.mins < nowMins);           // completed minutes only
  const f5 = fives(done).filter(x => x.n >= 5 || x.mins + 5 <= nowMins);
  const reads = (terrain._S.books[sym] && terrain._S.books[sym].reads) || [];
  let cum = 0, cumVol = 0, cumAvg = 0, prevGamma = null, pv = 0, vv = 0;
  const rows = f5.map((x, i) => {
    cum += x.sig; cumVol += x.volume;
    const st = h && h.slots.get(x.mins);
    if (st) cumAvg += st.mean;
    pv += (x.high + x.low + x.close) / 3 * x.volume; vv += x.volume;
    const rv = st && st.mean > 0 ? x.volume / st.mean : null, z = st && st.sd > 0 ? (x.volume - st.mean) / st.sd : null;
    const rd = reads.filter(r => r.mins <= x.mins + 5).at(-1);
    const g = rd && rd.net != null ? rd.net : null;
    const row = { mins: x.mins, open: x.open, close: x.close, high: x.high, low: x.low, volume: x.volume, rvol: rv, z, sig: x.sig, cumSig: cum, stack: cumAvg > 0 ? cumVol / cumAvg : null, vwap: vv ? pv / vv : null,
      read: read(x.sig, x.close - (i ? f5[i - 1].close : x.open)), cw: rd ? rd.cw : null, pw: rd ? rd.pw : null, gamma: g, dGamma: g != null && prevGamma != null ? g - prevGamma : null };
    if (g != null) prevGamma = g;
    return row;
  });
  const last5 = rows.at(-1), last1 = done.at(-1);
  let cand = null;
  if (last5) {
    const st = h && h.slots.get(last5.mins);
    const oneAvg = st ? st.mean / 5 : null;
    const dir = Math.sign(last5.close - last5.open);
    const gate = last5.rvol != null && last5.rvol >= GATE.rvol5 && (last5.z == null || last5.z >= GATE.z5);
    const confirm = !!(last1 && oneAvg > 0 && last1.volume >= GATE.confirm1 * oneAvg && Math.sign(last1.close - last1.open) === dir && dir !== 0);
    const stack = last5.stack != null && last5.stack >= GATE.stack;
    const px = last1 ? last1.close : last5.close;
    const brk = h && h.pdh && px > h.pdh ? "above PDH" : h && h.pdl && px < h.pdl ? "below PDL" : "inside";
    const side = dir > 0 && last5.cumSig > 0 && px >= (last5.vwap || 0) ? "LONG" : dir < 0 && last5.cumSig < 0 && px <= (last5.vwap || Infinity) ? "SHORT" : "—";
    // Adverse wave: biggest counter-move inside the last 60 minutes, in % and in median 5-min ranges.
    const win = done.filter(b => b.mins >= nowMins - 60);
    let adv = 0, hi = -Infinity, lo = Infinity;
    for (const b of win) { if (side === "SHORT") { lo = Math.min(lo, b.low); adv = Math.max(adv, (b.high / lo - 1) * 100); } else { hi = Math.max(hi, b.high); adv = Math.max(adv, (1 - b.low / hi) * 100); } }
    const ranges = rows.map(r => (r.high / r.low - 1) * 100).sort((a, b) => a - b), medR = ranges.length ? ranges[ranges.length >> 1] : null;
    cand = { symbol: sym, px, at: last5.mins, rvol: last5.rvol, z: last5.z, gate, confirm, stack, stackX: last5.stack, brk, side, cumSig: last5.cumSig, adverse: win.length ? adv : null, adverseX: medR ? adv / medR : null,
      passed: [gate, confirm, stack, brk !== "inside", side !== "—"].filter(Boolean).length, dayChg: mb.prevClose ? (px / mb.prevClose - 1) * 100 : null };
  }
  return { rows, cand, pdh: h && h.pdh, pdl: h && h.pdl, pdc: h && h.pdc, sessions: h && h.sessions };
}

// Wall & Floor view for one name.
function walls(sym, mb, nowMins) {
  const b = terrain._S.books[sym]; if (!b || !b.last) return null;
  const S = b.last.spot, rows = b.last.rows.filter(r => Math.abs(r.K / S - 1) <= 0.08);
  const flow = b.base930 ? M.flowOf(b.base930.rows, b.last.rows, S) : { perK: [] };
  const fk = new Map(flow.perK.map(k => [k.K, k]));
  const sh = v => v / S;                                   // $Γ per 1 % → shares per 1 %
  const strikes = rows.map(r => {
    const f = fk.get(r.K) || { nc: 0, np: 0, cg: 0, pg: 0, cd: 0.5, pd: -0.5 };
    return { K: r.K, dist: (r.K / S - 1) * 100, callSh: sh(r.c$ || 0), putSh: -sh(r.p$ || 0), resist: sh(r.net), nc: f.nc, np: f.np,
      dSupply: -(f.nc * f.cg + f.np * f.pg) * 100 * S * 0.01, cd: f.cd, pd: f.pd };
  });
  const above = strikes.filter(r => r.K > S).sort((a, b) => a.K - b.K), below = strikes.filter(r => r.K <= S).sort((a, b) => b.K - a.K);
  for (const side of [above, below]) {
    let path = 0;
    for (const r of side) { path += r.resist; r.path = path; r.toReach = path * Math.abs(r.dist); }
    for (let i = 0; i < side.length; i++) {
      const beyond = side.slice(i);
      r0(side[i], beyond, side === above);
    }
  }
  function r0(r, beyond, up) {
    r.aheadCtr = beyond.reduce((s, x) => s + (up ? x.nc : x.np), 0);
    r.aheadSh = beyond.reduce((s, x) => s + (up ? x.nc * x.cd : x.np * x.pd) * 100, 0);
    const what = up ? (r.aheadCtr < 0 ? "CALLS WRITTEN ABOVE" : r.aheadCtr > 0 ? "CALLS BOUGHT ABOVE" : "NO FLOW") : (r.aheadCtr < 0 ? "PUTS WRITTEN BELOW" : r.aheadCtr > 0 ? "PUTS BOUGHT BELOW" : "NO FLOW");
    r.read = (r.resist > 0 && r.dSupply > 0 ? "DEFENDED + " : "") + what;
  }
  const all = strikes.slice().sort((a, b) => b.K - a.K);
  const callWall = strikes.reduce((m, r) => r.callSh > (m ? m.callSh : 0) ? r : m, null);
  const putWall = strikes.reduce((m, r) => r.putSh < (m ? m.putSh : 0) ? r : m, null);
  const shelf = list => list.filter(r => Math.abs(r.dist) <= 2.5 && r.resist > 0 && r !== callWall && r !== putWall).sort((a, b) => b.resist - a.resist)[0] || null;
  const tape = mb ? signed(mb.bars, mb.prevClose).filter(x => x.mins < nowMins) : [];
  const levels = [["CALL WALL", callWall], ["SHELF ABOVE", shelf(above)], ["PUT WALL", putWall], ["SHELF BELOW", shelf(below)]].filter(x => x[1]).map(([name, r]) => ({ name, ...r, touch: touches(tape, r.K, nowMins) }));
  const cumSig = tape.reduce((s, x) => s + x.sig, 0), trail = tape.filter(x => x.mins >= nowMins - 30).reduce((s, x) => s + x.sig, 0);
  const lidNet = above.reduce((s, r) => s + r.nc, 0), floorNet = below.reduce((s, r) => s + r.np, 0);
  const optLean = (lidNet > 0 ? 1 : lidNet < 0 ? -1 : 0) - (floorNet > 0 ? 1 : floorNet < 0 ? -1 : 0);   // calls bought above / puts written below = up
  const tapeLean = Math.sign(cumSig);
  const summary = {
    options: (lidNet < 0 ? "calls written above" : lidNet > 0 ? "calls bought above" : "no call flow above") + " · " + (floorNet < 0 ? "puts written below" : floorNet > 0 ? "puts bought below" : "no put flow below"),
    lidNet, floorNet, cumSig, trail, traded: tape.reduce((s, x) => s + (x.volume || 0), 0),
    tape: tapeLean > 0 ? "tape buying since 09:30" : tapeLean < 0 ? "tape selling since 09:30" : "tape flat",
    agree: optLean === 0 || tapeLean === 0 ? "MIXED" : Math.sign(optLean) === tapeLean ? "AGREE" : "DISAGREE",
    open: tape[0] ? tape[0].open : null, px: tape.at(-1) ? tape.at(-1).close : S,
  };
  // Tilt: lid / floor flow per 15-minute slot from the polls.
  const reads = (b.reads || []).filter(r => r.lid != null);
  const slots = [];
  for (let m = 570; m < Math.min(nowMins, 960); m += 15) {
    const a = reads.filter(r => r.mins <= m).at(-1), z = reads.filter(r => r.mins <= m + 15).at(-1);
    if (!z || z === a) continue;
    slots.push({ mins: m, lid: z.lid - (a ? a.lid : 0), floor: z.floor - (a ? a.floor : 0), lidCum: z.lid, floorCum: z.floor });
  }
  // ΔOI: prior close file vs this morning's file, per contract.
  const close = terrain._S.closes[sym], morning = b.morning;
  let doi = null;
  if (close && close.oi && morning && morning.oi && close.day < terrain._S.day) {
    const cf = new Map((close.flow || []).map(k => [k.K, k]));
    const rowsOI = [];
    for (const key of new Set([...Object.keys(close.oi), ...Object.keys(morning.oi)])) {
      const [exp, cp, Ks] = key.split("|"), K = +Ks, was = close.oi[key] || 0, is = morning.oi[key] || 0, d = is - was;
      if (Math.abs(d) < 1) continue;
      const f = cf.get(K), net = f ? (cp === "C" ? f.nc : f.np) : null;
      const sign = d > 0 && net > 0 ? "OPENED LONG" : d > 0 && net < 0 ? "OPENED WRITTEN" : d < 0 ? "CLOSED" : "MIXED";
      rowsOI.push({ exp, cp, K, dist: (K / S - 1) * 100, oi: is, dOI: d, net, sign, dealer: sign === "OPENED LONG" ? "FUEL (dealers short)" : sign === "OPENED WRITTEN" ? "TOLL (written)" : "—" });
    }
    rowsOI.sort((a, b) => Math.abs(b.dOI) - Math.abs(a.dOI));
    doi = { closeDay: close.day, rows: rowsOI.filter(r => Math.abs(r.dOI) >= 300).slice(0, 25), top: rowsOI.slice(0, 12) };
  }
  return { symbol: sym, spot: S, at: b.last.at, strikes: all, levels, summary, slots, doi, expiries: b.expiries || [] };
}

// Touches of a level in today's 1-minute tape, and what happened 15 minutes after the last one.
function touches(tape, L, nowMins) {
  const hit = tape.filter(b => b.low <= L * 1.0005 && b.high >= L * 0.9995);
  if (!hit.length) return { n: 0, state: "UNTOUCHED" };
  const first = hit[0], last = hit.at(-1);
  const before = tape.filter(b => b.mins < first.mins).at(-1) || tape[0];
  const from = Math.sign(before.close - L) || Math.sign(tape[0].open - L) || 1;     // side the price came from
  const after = tape.filter(b => b.mins > last.mins && b.mins <= last.mins + 15);
  let state;
  if (nowMins - last.mins < 15 || after.length < 10) state = "WAITING";
  else if (after.every(b => Math.sign(b.close - L) === -from)) state = "BROKE";
  else if (Math.sign(after.at(-1).close - L) === from) state = "REJECTED";
  else state = "CONTESTED";
  const c15 = after.at(-1);
  return { n: hit.length, first: first.mins, last: last.mins, state, close15: c15 ? c15.close : null, vsLevel: c15 ? (c15.close / L - 1) * 100 : null };
}

// Scan every name with a book (every 2 min during the session).
async function cycle(log) {
  if (running) return running;
  running = (async () => {
    const p = nyParts(Date.now());
    if (!p.trading || p.mins < 575 || p.mins > 965) return;
    const syms = [...new Set(["SPY", "QQQ", ...Object.keys(terrain._S.books)])];
    const rows = [], errors = {};
    let i = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (i < syms.length) {
        const s = syms[i++];
        try {
          const [mb, h] = await Promise.all([terrain.minuteBars(s, 55e3), history(s, p.day).catch(e => { errors[s] = "history: " + e.message; return null; })]);
          const of = orderflow(s, mb, h, p.mins);
          if (of.cand) rows.push(of.cand);
        } catch (e) { errors[s] = e.message; }
      }
    }));
    rows.sort((a, b) => b.passed - a.passed || (b.rvol || 0) - (a.rvol || 0));
    scan = { at: new Date().toISOString(), mins: p.mins, rows, errors };
    if (log) log(`flow: ${rows.length} names scanned, ${rows.filter(r => r.gate).length} through the 5-min gate`);
  })().finally(() => { running = null; });
  return running;
}
function start(log) {
  const tick = () => cycle(log).catch(e => log && log("flow: " + e.message));
  setTimeout(tick, 40e3);
  setInterval(tick, 60e3).unref();
}

async function snapshot(view, symbol) {
  const p = nyParts(Date.now());
  const sym = String(symbol || "").toUpperCase() || (scan.rows.find(r => r.symbol !== "SPY" && r.symbol !== "QQQ") || {}).symbol || "SPY";
  let mb = null, h = null, err = null;
  if (view === "walls") await Promise.race([require("./zone").pollOne(sym).catch(() => {}), new Promise(r => setTimeout(r, 12000))]);
  try { mb = await terrain.minuteBars(sym, 50e3); } catch (e) { err = "1-minute bars: " + e.message; }
  if (view !== "walls") { try { h = await history(sym, p.day); } catch (e) { err = (err ? err + " · " : "") + "5-minute history: " + e.message; } }
  const nowMins = p.regular ? p.mins : 960;
  const base = { paper: true, orders: false, clock: p, symbol: sym, error: err, scanAt: scan.at, gates: GATE,
    notAvailable: "Order-book imbalance (OFI) and bid/offer refill need a Level-2 quote feed; none is connected, so they are not shown. Tape side = tick rule on 1-minute closes." };
  if (view === "walls") return { ...base, walls: walls(sym, mb, nowMins), names: Object.keys(terrain._S.books).sort() };
  const market = ["SPY", "QQQ"].map(s => scan.rows.find(r => r.symbol === s)).filter(Boolean);
  return { ...base, scan: scan.rows.filter(r => r.symbol !== "SPY" && r.symbol !== "QQQ"), market, scanErrors: Object.entries(scan.errors).slice(0, 15).map(([k, v]) => k + ": " + v),
    focus: mb ? { ...orderflow(sym, mb, h, nowMins), symbol: sym, prevClose: mb.prevClose, gammaSessions: gammaSessions(sym), expiries: (terrain._S.books[sym] || {}).expiries || [] } : null };
}

function gammaSessions(sym) {
  try { const s = books._sessions ? books._sessions() : null; if (!s) return []; return Object.keys(s).sort().slice(-20).map(d => ({ day: d, norm: s[d][sym] ? s[d][sym].norm : null })).filter(x => x.norm != null); } catch { return []; }
}

module.exports = { start, cycle, snapshot, _test: { signed, fives, orderflow, walls, touches, read } };
