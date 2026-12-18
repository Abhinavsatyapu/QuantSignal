// QuantSignal strike maps (/api/t/gex, /api/t/map). Built only from the public Nasdaq option chain (every strike,
// every expiry ≤ 45 days, via keyless.optionsBook) plus Yahoo quotes. Nasdaq publishes no greeks, so:
//   IV     — solved per contract from the bid/ask mid (Black–Scholes, r = 4%, no dividends) in keyless.withIv
//   gamma  — Black–Scholes gamma at that IV;  delta — N(d1) for calls, N(d1) − 1 for puts
//   GEX    — dealer gamma in $ per 1% move = gamma · OI · 100 · S² · 0.01, calls +, puts − (convention: customers
//            are net long calls and net long puts, dealers hold the other side — the usual public "naive GEX")
//   vGEX   — same as GEX with today's volume in place of open interest (where today's trading adds gamma)
//   DEX    — customer delta notional = delta · OI · 100 · S (dealers hold the opposite sign)
//   flip   — spot level where total GEX changes sign, found by re-pricing every contract's gamma at test spots
//   walls  — call wall = strike with the largest call GEX, put wall = strike with the largest put |GEX|
//   max pain (nearest expiry) — strike that minimises the total intrinsic value owed to option holders
//   expected move — nearest-expiry ATM straddle mid (≈ 1σ·0.8); ATM IV move = S · IV · √T
// Open interest updates once a day (OCC); volume and prices are delayed ~15 min on the free chain.
"use strict";
const keyless = require("./keyless");
const { nyParts } = require("./oms/simbroker");
const send = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); };
const sessionNow = () => { const p = nyParts(Date.now()); return { ...p, state: p.regular ? "REGULAR" : p.extended ? "EXTENDED" : "CLOSED" }; };

const R = 0.04, YR = 365 * 864e5;
function nCdf(x) { const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989422804 * Math.exp(-x * x / 2), p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return x > 0 ? 1 - p : p; }
const nPdf = x => Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
function greeks(S, K, T, iv, cp) {
  if (!(S > 0 && K > 0 && T > 0 && iv > 0)) return null;
  const sT = iv * Math.sqrt(T), d1 = (Math.log(S / K) + (R + iv * iv / 2) * T) / sT;
  return { gamma: nPdf(d1) / (S * sT), delta: cp === "C" ? nCdf(d1) : nCdf(d1) - 1 };
}
const yearsTo = exp => Math.max((exp - Date.now()) / YR, 1 / (365 * 24));   // floor at one hour so 0DTE gamma stays finite

function scopeFilter(legs, scope) {
  const exps = [...new Set(legs.map(l => l.exp))].sort((a, b) => a - b), first = exps[0];
  const lim = { "0dte": first, next: first, "7d": Date.now() + 7 * 864e5, "30d": Date.now() + 30 * 864e5 }[scope];
  if (scope === "0dte" || scope === "next") return legs.filter(l => l.exp === first);
  return lim ? legs.filter(l => l.exp <= lim) : legs;
}
function gexAt(legs, S) {                     // total GEX with every contract re-priced at spot S
  let t = 0; for (const l of legs) { if (!l.iv || !l.oi) continue; const g = greeks(S, l.strike, yearsTo(l.exp), l.iv, l.cp); if (g) t += (l.cp === "C" ? 1 : -1) * g.gamma * l.oi * 100 * S * S * 0.01; } return t;
}
// IV repair (data fix, this page only; the shared solver in keyless/books-math that the GAMMA tab uses is untouched).
// The shared solver assumes no dividends and rejects any mid within max($0.02, 0.02%·S) of intrinsic, so ~40% of SPY contracts
// (most ITM calls, every option under ~$0.14) came back with no IV and were silently left out of GEX/vGEX/DEX.
// Here each strike/expiry takes the IV of its out-of-the-money side (call at/above spot, put below), solved by bisection
// down to a $0.01 mid, and both legs at that strike use it. Contracts whose expiry has passed are dropped.
function bsPx(S, K, T, iv, cp) { const s = iv * Math.sqrt(T), d1 = (Math.log(S / K) + (R + iv * iv / 2) * T) / s, d2 = d1 - s, c = S * nCdf(d1) - K * Math.exp(-R * T) * nCdf(d2); return cp === "P" ? c - S + K * Math.exp(-R * T) : c; }
function solveIv(price, S, K, T, cp) {
  if (!(price >= 0.01 && T > 0)) return null; const intr = cp === "C" ? Math.max(0, S - K) : Math.max(0, K - S); if (price <= intr) return null;
  let lo = 0.01, hi = 5; if (bsPx(S, K, T, hi, cp) < price || bsPx(S, K, T, lo, cp) > price) return null;
  for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (bsPx(S, K, T, m, cp) > price) hi = m; else lo = m; } return (lo + hi) / 2;
}
const midPx = l => l.bid > 0 && l.ask > 0 ? (l.bid + l.ask) / 2 : l.last > 0 ? l.last : null;
function repairIv(legs, S) {
  const now = Date.now(), live = legs.filter(l => l.exp > now), pair = new Map(); let repaired = 0;
  for (const l of live) { const k = l.exp + "|" + l.strike, p = pair.get(k) || {}; p[l.cp] = l; pair.set(k, p); }
  const ivOf = new Map();
  for (const [k, p] of pair) { const [exp, K] = k.split("|").map(Number), T = yearsTo(exp), otm = K >= S ? p.C : p.P, itm = K >= S ? p.P : p.C;
    let iv = otm ? solveIv(midPx(otm), S, K, T, otm.cp) : null;
    if (iv == null && itm) iv = solveIv(midPx(itm), S, K, T, itm.cp);
    if (iv == null) iv = (otm && otm.iv) || (itm && itm.iv) || null;
    ivOf.set(k, iv); }
  const out = live.map(l => { const iv = ivOf.get(l.exp + "|" + l.strike); if (iv && !l.iv) repaired++; return { ...l, iv: iv || null }; });
  return { legs: out.length ? out : legs, repaired, expired: out.length ? legs.length - live.length : 0 };
}
function compute(book, quote, scope) {
  const S = (quote && quote.last) || book.spot, fixed = repairIv(book.legs, S), all = fixed.legs, legs = scopeFilter(all, scope);
  const exps = [...new Set(all.map(l => l.exp))].sort((a, b) => a - b);
  const byK = new Map(); let noIv = 0;
  for (const l of legs) {
    const k = byK.get(l.strike) || { k: l.strike, cGex: 0, pGex: 0, cVgex: 0, pVgex: 0, cDex: 0, pDex: 0, cOi: 0, pOi: 0, cVol: 0, pVol: 0, cPrem: 0, pPrem: 0 };
    const g = l.iv ? greeks(S, l.strike, yearsTo(l.exp), l.iv, l.cp) : null; if (!g) noIv++;
    const mid = l.bid > 0 && l.ask > 0 ? (l.bid + l.ask) / 2 : l.last || 0, C = l.cp === "C";
    if (g) { const gx = g.gamma * 100 * S * S * 0.01; if (C) { k.cGex += gx * l.oi; k.cVgex += gx * l.vol; k.cDex += g.delta * l.oi * 100 * S; } else { k.pGex -= gx * l.oi; k.pVgex -= gx * l.vol; k.pDex += g.delta * l.oi * 100 * S; } }
    if (C) { k.cOi += l.oi; k.cVol += l.vol; k.cPrem += l.vol * mid * 100; } else { k.pOi += l.oi; k.pVol += l.vol; k.pPrem += l.vol * mid * 100; }
    byK.set(l.strike, k);
  }
  const strikes = [...byK.values()].sort((a, b) => a.k - b.k).map(k => ({ ...k, gex: k.cGex + k.pGex, vgex: k.cVgex + k.pVgex, dex: k.cDex + k.pDex, oi: k.cOi + k.pOi, vol: k.cVol + k.pVol, prem: k.cPrem - k.pPrem }));
  const sum = f => strikes.reduce((t, k) => t + k[f], 0);
  const callWall = strikes.reduce((b, k) => !b || k.cGex > b.cGex ? k : b, null), putWall = strikes.reduce((b, k) => !b || k.pGex < b.pGex ? k : b, null);
  const near = strikes.filter(k => Math.abs(k.k / S - 1) <= 0.03), magnet = near.reduce((b, k) => !b || Math.abs(k.gex) > Math.abs(b.gex) ? k : b, null);
  const cOiWall = strikes.reduce((b, k) => !b || k.cOi > b.cOi ? k : b, null), pOiWall = strikes.reduce((b, k) => !b || k.pOi > b.pOi ? k : b, null);
  // gamma-flip curve: total GEX re-priced across ±12% of spot
  const curve = []; for (let i = -40; i <= 40; i++) { const x = S * (1 + i * 0.003); curve.push({ s: +x.toFixed(2), gex: gexAt(legs, x) }); }
  let flip = null; for (let i = 1; i < curve.length; i++) { const a = curve[i - 1], b = curve[i]; if ((a.gex <= 0) !== (b.gex <= 0)) { const x = a.s + (b.s - a.s) * (-a.gex) / (b.gex - a.gex); if (flip == null || Math.abs(x - S) < Math.abs(flip - S)) flip = x; } }
  // nearest expiry: max pain + straddle expected move + ATM IV
  const e0 = exps.find(e => e >= Date.now() - 6 * 3600e3) || exps[0], l0 = all.filter(l => l.exp === e0), K0 = [...new Set(l0.map(l => l.strike))].sort((a, b) => a - b);
  let maxPain = null, best = Infinity; for (const K of K0) { let pay = 0; for (const l of l0) pay += l.oi * 100 * (l.cp === "C" ? Math.max(0, K - l.strike) : Math.max(0, l.strike - K)); if (pay < best) { best = pay; maxPain = K; } }
  const atmK = K0.reduce((b, k) => b == null || Math.abs(k - S) < Math.abs(b - S) ? k : b, null), mid = l => l && l.bid > 0 && l.ask > 0 ? (l.bid + l.ask) / 2 : null;
  const ac = l0.find(l => l.strike === atmK && l.cp === "C"), ap = l0.find(l => l.strike === atmK && l.cp === "P"), straddle = mid(ac) != null && mid(ap) != null ? mid(ac) + mid(ap) : null;
  const atmIv = ac && ap && ac.iv && ap.iv ? (ac.iv + ap.iv) / 2 : (ac && ac.iv) || (ap && ap.iv) || null, T0 = yearsTo(e0);
  // strike × expiry heat map (net GEX), 25 strikes around spot × first 8 expiries
  const hk = [...new Set(all.map(l => l.strike))].sort((a, b) => Math.abs(a - S) - Math.abs(b - S)).slice(0, 25).sort((a, b) => b - a), he = exps.slice(0, 8);
  const cell = new Map(); for (const l of all) { if (!he.includes(l.exp) || !hk.includes(l.strike) || !l.iv) continue; const g = greeks(S, l.strike, yearsTo(l.exp), l.iv, l.cp); if (!g) continue; const key = l.strike + "|" + l.exp; cell.set(key, (cell.get(key) || 0) + (l.cp === "C" ? 1 : -1) * g.gamma * l.oi * 100 * S * S * 0.01); }
  const heat = { strikes: hk, expiries: he, cells: hk.map(k => he.map(e => cell.has(k + "|" + e) ? cell.get(k + "|" + e) : null)) };
  const netGex = sum("gex"), cPrem = sum("cPrem"), pPrem = sum("pPrem");
  return {
    spot: S, scope, expiries: exps, ivRepaired: fixed.repaired, expiredDropped: fixed.expired, scopeExpiries: [...new Set(legs.map(l => l.exp))].length, contracts: legs.length, noIv,
    totals: { netGex, callGex: sum("cGex"), putGex: sum("pGex"), netVgex: sum("vgex"), netDex: sum("dex"), callOi: sum("cOi"), putOi: sum("pOi"), callVol: sum("cVol"), putVol: sum("pVol"), callPrem: cPrem, putPrem: pPrem,
      pcrOi: sum("cOi") ? sum("pOi") / sum("cOi") : null, pcrVol: sum("cVol") ? sum("pVol") / sum("cVol") : null, flowBias: cPrem > 0 && pPrem > 0 ? (cPrem - pPrem) / (cPrem + pPrem) : null /* one side with no prints is a gap in the free chain, not a 100% lean */ },
    levels: { flip, callWall: callWall && callWall.k, putWall: putWall && putWall.k, magnet: magnet && magnet.k, callOiWall: cOiWall && cOiWall.k, putOiWall: pOiWall && pOiWall.k, maxPain, maxPainExpiry: e0,
      straddle, expMovePct: straddle ? straddle / S * 100 : null, atmIv, ivMove: atmIv ? S * atmIv * Math.sqrt(T0) : null },
    regime: netGex >= 0 ? (flip == null || S >= flip ? "POSITIVE" : "POSITIVE·BELOW FLIP") : (flip != null && S > flip ? "NEGATIVE·ABOVE FLIP" : "NEGATIVE"),
    strikes, curve, heat,
  };
}
// ---------- state: per-symbol cache, intraday history (since this server instance started), overview scanner ----------
const UNIVERSE = ["SPY", "QQQ", "IWM", "DIA", "NVDA", "TSLA", "AAPL", "MSFT", "AMZN", "META", "GOOGL", "AMD", "AVGO", "NFLX", "PLTR", "COIN", "MSTR", "SMH", "TLT", "GLD", "MU", "UBER", "JPM", "XLF"];
const cache = new Map(), hist = new Map();
let quoteFn = null;
async function quoteOf(sym) { if (!quoteFn) return null; const q = await quoteFn([sym]).catch(() => []); return q && q[0] && q[0].last != null ? q[0] : null; }
async function snapshot(sym, scope = "all") {
  const key = sym + "|" + scope, c = cache.get(key);
  if (c && Date.now() - c.at < 45e3) return c.v;
  const [book, q] = await Promise.all([keyless.optionsBook(sym), quoteOf(sym)]);
  const v = { symbol: sym, name: q && q.name, quote: q ? { last: q.last, pct: q.pct, chg: q.chg, dly: q.dly, t: q.t } : null, source: book.source + "; IV/greeks computed (Black–Scholes from bid/ask mid)", bookAt: new Date().toISOString(), ...compute(book, q, scope) };
  cache.set(key, { at: Date.now(), v });
  if (scope === "all") { const h = hist.get(sym) || []; const last = h[h.length - 1]; if (!last || Date.now() - last.t > 55e3) { h.push({ t: Date.now(), spot: v.spot, gex: v.totals.netGex, flip: v.levels.flip, dex: v.totals.netDex, bias: v.totals.flowBias }); if (h.length > 600) h.shift(); hist.set(sym, h); } }
  return v;
}
const overview = new Map(); let scanI = 0, scanErr = {};
async function scanOne() {
  const sym = UNIVERSE[scanI++ % UNIVERSE.length];
  try { const v = await snapshot(sym, "all"); overview.set(sym, { s: sym, name: v.name, spot: v.spot, pct: v.quote && v.quote.pct, dly: v.quote && v.quote.dly, regime: v.regime, ...v.levels, netGex: v.totals.netGex, netDex: v.totals.netDex, netVgex: v.totals.netVgex, callPrem: v.totals.callPrem, putPrem: v.totals.putPrem, flowBias: v.totals.flowBias, pcrVol: v.totals.pcrVol, pcrOi: v.totals.pcrOi, topVol: v.strikes.slice().sort((a, b) => b.vol - a.vol)[0], at: v.bookAt }); delete scanErr[sym]; }
  catch (e) { scanErr[sym] = e.message; }
}
function start(quotes) {
  quoteFn = quotes;
  const loop = () => { const live = sessionNow().extended; scanOne().finally(() => setTimeout(loop, live ? 6000 : 45000)); };
  setTimeout(loop, 4000);
}
async function handle(req, res, url) {
  const p = url.pathname;
  if (p === "/api/t/gex") {
    const sym = String(url.searchParams.get("s") || "SPY").toUpperCase().replace(/[^A-Z0-9.^\-]/g, "").slice(0, 10) || "SPY", scope = ["all", "0dte", "7d", "30d"].includes(url.searchParams.get("scope")) ? url.searchParams.get("scope") : "all";
    try { const v = await snapshot(sym, scope); return send(res, 200, { at: new Date().toISOString(), session: sessionNow(), ...v, history: (hist.get(sym) || []).slice(-390), method: METHOD }); }
    catch (e) { return send(res, 502, { error: sym + ": " + e.message, symbol: sym }); }
  }
  if (p === "/api/t/map") {
    const rows = UNIVERSE.map(s => overview.get(s)).filter(Boolean);
    return send(res, 200, { at: new Date().toISOString(), session: sessionNow(), universe: UNIVERSE.length, scanned: rows.length, rows, errors: scanErr, method: METHOD, source: "Nasdaq full option book (≤45 d) per symbol, rescanned in rotation (~2.5 min per full pass in session); quotes Yahoo" });
  }
  return send(res, 404, { error: "unknown map route" });
}
const METHOD = {
  gex: "GEX ($ per 1% move) = Σ gamma · OI · 100 · S² · 0.01; calls +, puts − (customers assumed net long both; dealers hold the other side).",
  vgex: "vGEX = same as GEX with today's contract volume instead of open interest.",
  dex: "DEX = Σ delta · OI · 100 · S (customer delta notional; dealer hedge is the opposite sign).",
  iv: "Nasdaq's chain has no greeks: IV is solved from each contract's bid/ask mid with Black–Scholes (r = 4%, no dividend); gamma/delta from that IV. Contracts with no two-sided quote get no greeks.",
  flip: "Gamma flip = spot price where total GEX (every contract re-priced at that spot) crosses zero, searched ±12% around spot.",
  walls: "Call wall = strike with largest call GEX; put wall = strike with largest put |GEX|; OI walls = strikes with the most call / put open interest; magnet = largest |net GEX| strike within ±3% of spot.",
  maxPain: "Max pain (nearest expiry) = settlement strike that minimises the total intrinsic value of all open calls and puts.",
  move: "Expected move = nearest-expiry ATM straddle mid; IV move = S · ATM IV · √T.",
  flow: "Premium = volume × mid × 100. Flow bias = (call − put premium) / (call + put premium). Side of trade (buy vs sell) is not in the free chain.",
  data: "Open interest is the previous close's OCC count (updates once a day). Volume and quotes are delayed ~15 min. History lines are kept in memory since this server instance started.",
};
module.exports = { handle, start, compute, greeks, _test: { compute, greeks, gexAt, repairIv, solveIv } };
