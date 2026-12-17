// Pure math for the Gamma Terrain + Ignition page. No I/O.
// Sign convention: per-strike dealer gamma = call $Γ − put $Γ (dealers long calls / short puts, the usual GEX read).
//   positive = VALLEY (dealers long gamma, they sell rips and buy dips → price pins)
//   negative = CREST  (dealers short gamma, they chase → moves amplify)
"use strict";

const BAND = 0.15;            // strikes within ±15 % of spot
const FEATURE_MIN = 0.08;     // a band counts as a feature at ≥ 8 % of the largest band in range
const PUSH = 1.5;             // ignition: +1.5 % from the open
const PUSH_BY = 10 * 60 + 30; // push must happen by 10:30 ET
const DECIDE_AFTER = 30;      // decision 30 min after the push bar
const DISLOCATED = 3;         // |gap| ≥ 3 % = dislocated open
const RULE_BAR = { n: 25, closeMed: 0.75, up: 60 };

function ncdf(x) { const t = 1 / (1 + 0.2316419 * Math.abs(x)); const d = 0.3989423 * Math.exp(-x * x / 2); const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return x > 0 ? 1 - p : p; }
function bs(S, K, T, iv) {
  if (!(S > 0 && K > 0 && T > 0 && iv > 0)) return null;
  const d1 = (Math.log(S / K) + (0.04 + iv * iv / 2) * T) / (iv * Math.sqrt(T));
  return { gamma: Math.exp(-d1 * d1 / 2) / Math.sqrt(2 * Math.PI) / (S * iv * Math.sqrt(T)), dCall: ncdf(d1) };
}
// Years to the 16:00 ET close of the expiry day; 0 once it has expired (expired contracts leave the book).
function yearsTo(expIso, nowMs) {
  const exp = Date.parse(expIso + "T21:00:00Z");           // 16:00 ET close (approx; DST error ≤ 1 h)
  if (exp <= nowMs) return 0;
  return Math.max((exp - nowMs) / (365 * 864e5), 1 / (365 * 24));
}

// Ladder: per-strike dealer $Γ per 1 % move, plus per-strike signed-flow inputs.
function ladderOf(chain, nowMs) {
  const S = chain.spot, byK = new Map();
  for (const o of chain.legs || []) {
    if (!(o.K > 0) || Math.abs(o.K / S - 1) > BAND || !o.expIso) continue;
    const T = yearsTo(o.expIso, nowMs); if (T <= 0) continue;
    const g = Number.isFinite(o.gamma) && o.gamma > 0 ? { gamma: o.gamma, dCall: null } : bs(S, o.K, T, o.iv);
    const greek = bs(S, o.K, T, o.iv);
    const gam = g ? g.gamma : 0;
    const row = byK.get(o.K) || { K: o.K, c$: 0, p$: 0, net: 0, cv: 0, pv: 0, cm: 0, pm: 0, cg: 0, pg: 0, cd: 0, pd: 0, cvw: 0, pvw: 0 };
    const dollar = gam * (o.oi || 0) * 100 * S * S * 0.01;
    if (o.cp === "C") {
      row.net += dollar; row.c$ += dollar; row.cv += o.vol || 0;
      if (o.mid > 0 && (o.vol || 0) > 0) { row.cm += o.mid * o.vol; row.cvw += o.vol; }
      row.cg += gam * (o.vol || 0); row.cd += (greek ? greek.dCall : 0.5) * (o.vol || 0);
    } else if (o.cp === "P") {
      row.net -= dollar; row.p$ += dollar; row.pv += o.vol || 0;
      if (o.mid > 0 && (o.vol || 0) > 0) { row.pm += o.mid * o.vol; row.pvw += o.vol; }
      row.pg += gam * (o.vol || 0); row.pd += (greek ? greek.dCall - 1 : -0.5) * (o.vol || 0);
    }
    byK.set(o.K, row);
  }
  const rows = [...byK.values()].sort((a, b) => a.K - b.K).map(r => ({
    K: r.K, net: r.net, c$: r.c$, p$: r.p$, cv: r.cv, pv: r.pv,
    cm: r.cvw ? r.cm / r.cvw : null, pm: r.pvw ? r.pm / r.pvw : null,   // volume-weighted mid across expiries
    cg: r.cv ? r.cg / r.cv : 0, pg: r.pv ? r.pg / r.pv : 0,              // avg gamma per contract traded
    cd: r.cv ? r.cd / r.cv : 0.5, pd: r.pv ? r.pd / r.pv : -0.5,
  }));
  return rows;
}

// Net dealer gamma at a hypothetical spot x (for the flip). Uses the same OI.
function flipOf(chain, nowMs) {
  const S = chain.spot, legs = [];
  for (const o of chain.legs || []) {
    if (!(o.K > 0 && o.oi > 0 && o.iv > 0) || !o.expIso) continue;
    const T = yearsTo(o.expIso, nowMs); if (T <= 0 || T > 60 / 365) continue;
    legs.push([o.cp === "C" ? 1 : -1, o.K, T, o.iv, o.oi]);
  }
  if (!legs.length) return null;
  const at = x => legs.reduce((s, [sg, K, T, iv, oi]) => { const b = bs(x, K, T, iv); return s + (b ? sg * b.gamma * oi * 100 * x * x * 0.01 : 0); }, 0);
  let prev = null, flip = null;
  for (let k = -60; k <= 60; k++) {
    const x = S * (1 + k * 0.0025), v = at(x);
    if (prev && Math.sign(v) !== Math.sign(prev.v) && prev.v !== 0) {
      const f = prev.x + (x - prev.x) * (-prev.v) / (v - prev.v);
      if (flip == null || Math.abs(f - S) < Math.abs(flip - S)) flip = f;
    }
    prev = { x, v };
  }
  return { flip, netAtSpot: at(S) };
}

// Group adjacent same-sign strikes into bands; keep bands ≥ FEATURE_MIN of the largest.
function featuresOf(rows) {
  const bands = [];
  const peak = Math.max(0, ...rows.map(r => Math.abs(r.net)));
  for (const r of rows) {
    // Strikes under 5 % of the biggest strike are "plain": they split bands instead of joining them.
    const sign = Math.abs(r.net) < 0.05 * peak ? 0 : r.net > 0 ? 1 : -1;
    const last = bands.at(-1);
    if (last && last.sign === sign) { last.hi = r.K; last.sum += r.net; if (Math.abs(r.net) > Math.abs(last.peakNet)) { last.peak = r.K; last.peakNet = r.net; } }
    else bands.push({ sign, lo: r.K, hi: r.K, sum: r.net, peak: r.K, peakNet: r.net });
  }
  const max = Math.max(0, ...bands.map(b => Math.abs(b.sum)));
  return bands.filter(b => b.sign !== 0 && max > 0 && Math.abs(b.sum) >= FEATURE_MIN * max)
    .map(b => ({ kind: b.sign > 0 ? "VALLEY" : "CREST", lo: b.lo, hi: b.hi, peak: b.peak, size: b.sum }));
}

function stepOf(rows) {
  const d = []; for (let i = 1; i < rows.length; i++) d.push(rows[i].K - rows[i - 1].K);
  d.sort((a, b) => a - b); return d.length ? d[Math.floor(d.length / 2)] : 0;
}

// Where is spot on the terrain, and what does a push meet each way.
function readTerrain(rows, spot, flipInfo) {
  const feats = featuresOf(rows), half = stepOf(rows) / 2;
  const here = feats.find(f => spot >= f.lo - half && spot <= f.hi + half) || null;
  const above = feats.filter(f => f.lo - half > spot && f !== here).sort((a, b) => a.lo - b.lo)[0] || null;
  const below = feats.filter(f => f.hi + half < spot && f !== here).sort((a, b) => b.hi - a.hi)[0] || null;
  const flip = flipInfo ? flipInfo.flip : null;
  const netAtSpot = flipInfo ? flipInfo.netAtSpot : null;
  // Walls: the strike with the most call / put gamma (falls back to net sign when only net is stored).
  const cOf = r => r.c$ != null ? r.c$ : Math.max(r.net, 0), pOf = r => r.p$ != null ? r.p$ : Math.max(-r.net, 0);
  const callWall = rows.reduce((b, r) => cOf(r) > (b ? cOf(b) : 0) ? r : b, null);
  const putWall = rows.reduce((b, r) => pOf(r) > (b ? pOf(b) : 0) ? r : b, null);
  const loc = here ? (here.kind === "VALLEY" ? "IN A VALLEY" : "ON A CREST") : "ON THE PLAIN";
  // Score: −1 (fully short gamma, amplifying) … +1 (fully long gamma, pinning), local ±3 %.
  // Low-priced names list strikes $1–5 apart, so ±3 % can hold one or two strikes and the score snaps to a false ±1.00.
  // Use ±3 % when it holds at least 6 strikes with gamma; otherwise the 6 nearest strikes with gamma (max ±15 %).
  // If that still leaves fewer than 4, or only one side of the book was measured, the score is not shown (null).
  const live = rows.filter(r => r.net !== 0 && Math.abs(r.K / spot - 1) <= 0.15);
  let local = live.filter(r => Math.abs(r.K / spot - 1) <= 0.03);
  if (local.length < 6) local = live.slice().sort((a, b) => Math.abs(a.K - spot) - Math.abs(b.K - spot)).slice(0, 6);
  let pos = 0, neg = 0;
  for (const r of local) { if (r.net > 0) pos += r.net; else neg -= r.net; }
  const sided = rows.some(r => (r.c$ || 0) > 0) && rows.some(r => (r.p$ || 0) > 0) || rows.every(r => r.c$ == null);
  const score = local.length >= 4 && sided && pos + neg > 0 ? (pos - neg) / (pos + neg) : null;
  let terrain = "OTHER";
  if (here && here.kind === "CREST" || (score != null && score < -0.1) || (netAtSpot != null && netAtSpot < 0)) terrain = "AMPLIFIED";
  else if (here && here.kind === "VALLEY" || (score != null && score > 0.3)) terrain = "PINNED";
  const dist = f => f ? ((f.kind === "VALLEY" || f.kind === "CREST") ? ((f.lo > spot ? f.lo : f.hi) / spot - 1) * 100 : null) : null;
  return {
    loc, here, above, below, flip, score, terrain, features: feats,
    aboveDist: dist(above), belowDist: dist(below),
    callWall: callWall ? callWall.K : null, putWall: putWall ? putWall.K : null,
    openAir: !above || dist(above) > 15,
  };
}

// Signed customer flow between a baseline ladder and now: added volume counts as bought if the
// strike's mid rose, sold if it fell (no tick-level side in public chains). Customer Γ > 0 = crests building.
function flowOf(base, now, spot) {
  const a = new Map((base || []).map(r => [r.K, r]));
  let custDelta = 0, custGamma = 0, custGammaAbove = 0, signed = 0, bought = [], callsNet = 0, putsNet = 0, near = 0;
  const perK = [];
  for (const r of now || []) {
    const p = a.get(r.K); if (!p) continue;
    const dc = Math.max(0, r.cv - p.cv), dp = Math.max(0, r.pv - p.pv);
    const sc = r.cm != null && p.cm != null ? Math.sign(r.cm - p.cm) : 0;
    const sp = r.pm != null && p.pm != null ? Math.sign(r.pm - p.pm) : 0;
    const nc = sc * dc, np = sp * dp;                       // contracts, + = customers bought
    if (Math.abs(r.K / spot - 1) <= 0.02) near += dc + dp;
    if (sc || sp) signed++;
    callsNet += nc; putsNet += np;
    const d = (nc * r.cd + np * r.pd) * 100 * spot;         // $ delta
    const g = (nc * r.cg + np * r.pg) * 100 * spot * spot * 0.01;
    custDelta += d; custGamma += g; if (r.K >= spot) custGammaAbove += g;
    perK.push({ K: r.K, g, nc, np, cg: r.cg, pg: r.pg, cd: r.cd, pd: r.pd });
  }
  return { custDelta, custGamma, custGammaAbove, callsNet, putsNet, perK, signed, near };
}

// Overnight rewrite: prior close ladder vs the morning ladder at the valley strikes near spot.
function rewriteOf(closeRows, morningRows, spot) {
  if (!closeRows || !morningRows) return null;
  const m = new Map(morningRows.map(r => [r.K, r.net]));
  const near = closeRows.filter(r => r.net > 0 && Math.abs(r.K / spot - 1) <= 0.05);
  if (!near.length) {
    const newCrest = morningRows.some(r => r.net < 0 && Math.abs(r.K / spot - 1) <= 0.03) && !closeRows.some(r => r.net < 0 && Math.abs(r.K / spot - 1) <= 0.03);
    return { verdict: newCrest ? "NEW CREST" : "NO VALLEY AT CLOSE", strikes: [] };
  }
  const was = near.reduce((s, r) => s + r.net, 0), is = near.reduce((s, r) => s + (m.get(r.K) || 0), 0);
  const ratio = was > 0 ? is / was : null;
  const verdict = ratio == null ? "UNKNOWN" : ratio < 0 ? "NEW CREST" : ratio < 0.3 ? "VALLEY GONE" : ratio < 0.7 ? "VALLEY THINNED" : "VALLEY KEPT";
  return { verdict, ratio, strikes: near.slice(0, 6).map(r => ({ K: r.K, close: r.net, morning: m.get(r.K) ?? null })) };
}

function vwap(bars, uptoMins) {
  let pv = 0, v = 0;
  for (const b of bars) { if (b.mins > uptoMins) break; const tp = (b.high + b.low + b.close) / 3; pv += tp * (b.volume || 0); v += b.volume || 0; }
  return v > 0 ? pv / v : null;
}

// Ignition from regular-session 1-minute bars.
// Better than the reference rule: the push must (1) be ≥ +1.5 % from the open by 10:30, (2) run on
// above-normal volume pace, (3) be above session VWAP, and (4) beat SPY over the same window by ≥ 1 pp.
function findPush(bars, open, ctx) {
  if (!(open > 0) || !bars || !bars.length) return null;
  for (const b of bars) {
    if (b.mins < 9 * 60 + 31 || b.mins > PUSH_BY) continue;
    const pct = (b.close / open - 1) * 100;
    if (pct < PUSH) continue;
    const vw = vwap(bars, b.mins);
    const volSoFar = bars.filter(x => x.mins <= b.mins).reduce((s, x) => s + (x.volume || 0), 0);
    const pace = ctx.avgVol > 0 ? volSoFar / (ctx.avgVol * expectedShare(b.mins)) : null;
    const spyPct = ctx.spyAt ? ctx.spyAt(b.mins) : null;
    return { mins: b.mins, px: b.close, pct, vwap: vw, aboveVwap: vw == null ? null : b.close > vw, pace, rel: spyPct == null ? null : pct - spyPct };
  }
  return null;
}
// Share of a normal day's volume done by `mins` (U-shaped intraday profile, regular session).
function expectedShare(mins) {
  const t = Math.min(Math.max(mins - 570, 1), 390);
  // ~10 % in the first 15 min, ~25 % by 10:30, ~50 % by 12:30, ~75 % by 15:00, 100 % at the close
  const pts = [[0, 0], [15, 0.10], [60, 0.25], [180, 0.50], [330, 0.75], [390, 1]];
  for (let i = 1; i < pts.length; i++) if (t <= pts[i][0]) { const [x0, y0] = pts[i - 1], [x1, y1] = pts[i]; return y0 + (y1 - y0) * (t - x0) / (x1 - x0); }
  return 1;
}

// Verdict at the decision bar (push + 30 min).
function verdictOf(push, decision, terrainAtPush, flow) {
  const built = flow && flow.custDelta > 0 && flow.custGammaAbove > 0;
  const held = decision && push && decision.px >= push.px - (push.px - push.open) * 0.25 && (decision.vwap == null || decision.px >= decision.vwap);
  const lidNear = terrainAtPush && terrainAtPush.above && terrainAtPush.above.kind === "VALLEY" && terrainAtPush.aboveDist != null && terrainAtPush.aboveDist <= 1;
  const quality = push && push.aboveVwap !== false && (push.pace == null || push.pace >= 1.2) && (push.rel == null || push.rel >= 1);
  const state = !decision ? "PENDING" : held ? (built ? "BUILT" : "HELD") : "FAILED";
  let verdict;
  if (!decision) verdict = "PENDING";
  else if (lidNear) verdict = "TRAP";
  else if (terrainAtPush && terrainAtPush.terrain === "AMPLIFIED" && built && held && quality) verdict = "SETUP";
  else if (!built) verdict = "UNSUPPORTED";
  else if (!held) verdict = "TRAP";
  else if (terrainAtPush && terrainAtPush.terrain === "PINNED") verdict = "PINNED";
  else verdict = "BOTH";
  return { verdict, state, built: !!built, held: !!held, quality: !!quality, lidNear: !!lidNear };
}

function median(a) { const s = a.filter(Number.isFinite).sort((x, y) => x - y); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }

// Forward count across all logged days. Nothing here is copied from a backtest.
function forwardCount(rows) {
  const by = {};
  for (const r of rows) if (r.close != null) (by[r.verdict] = by[r.verdict] || []).push(r);
  return Object.entries(by).map(([verdict, xs]) => {
    const n = xs.length, closeMed = median(xs.map(x => x.close)), up = xs.filter(x => x.close > 0).length / n * 100;
    return { verdict, n, dates: new Set(xs.map(x => x.day)).size, closeMed, up, maeMed: median(xs.map(x => x.mae)), extMed: median(xs.map(x => x.ext)),
      rule: n >= RULE_BAR.n && closeMed > RULE_BAR.closeMed && up >= RULE_BAR.up };
  }).sort((a, b) => ["SETUP", "BOTH", "PINNED", "UNSUPPORTED", "TRAP"].indexOf(a.verdict) - ["SETUP", "BOTH", "PINNED", "UNSUPPORTED", "TRAP"].indexOf(b.verdict));
}

// ATM IV by expiry bucket: front (≤7 d), 8–30 d, > 30 d; term = front / >30 d.
function ivBuckets(chain, nowMs) {
  const S = chain.spot, b = { front: [], mid: [], back: [] };
  for (const o of chain.legs || []) {
    if (!(o.iv > 0) || !o.expIso || Math.abs(o.K / S - 1) > 0.03) continue;
    const d = yearsTo(o.expIso, nowMs) * 365; if (d <= 0) continue;
    (d <= 7 ? b.front : d <= 30 ? b.mid : b.back).push(o.iv * 100);
  }
  const f = median(b.front), m = median(b.mid), k = median(b.back);
  return { front: f, mid: m, back: k, term: f != null && k ? f / k : null };
}

// Per-expiry book: net dealer $Γ, biggest strike, OI split, ATM IV and the 1-σ expected range to that expiry.
function expiriesOf(chain, nowMs, max = 6) {
  const S = chain.spot, by = new Map();
  for (const o of chain.legs || []) {
    if (!o.expIso || !(o.K > 0)) continue;
    const T = yearsTo(o.expIso, nowMs); if (T <= 0) continue;
    const e = by.get(o.expIso) || { exp: o.expIso, T, net: 0, strikes: new Map(), ivs: [] };
    const b = bs(S, o.K, T, o.iv); const g = Number.isFinite(o.gamma) && o.gamma > 0 ? o.gamma : b ? b.gamma : 0;
    const d = g * (o.oi || 0) * 100 * S * S * 0.01;
    e.net += o.cp === "C" ? d : -d;
    const k = e.strikes.get(o.K) || { K: o.K, c: 0, p: 0, g: 0 };
    if (o.cp === "C") k.c += o.oi || 0; else k.p += o.oi || 0;
    k.g += d; e.strikes.set(o.K, k);
    if (o.iv > 0 && Math.abs(o.K / S - 1) <= 0.03) e.ivs.push(o.iv);
    by.set(o.expIso, e);
  }
  return [...by.values()].sort((a, b) => a.exp.localeCompare(b.exp)).slice(0, max).map(e => {
    const big = [...e.strikes.values()].sort((a, b) => b.g - a.g)[0];
    const iv = median(e.ivs);
    const move = iv ? iv * Math.sqrt(e.T) * 100 : null;
    return { exp: e.exp, dte: Math.max(0, Math.round(e.T * 365)), net: e.net, strike: big ? { K: big.K, dist: (big.K / S - 1) * 100, c: big.c, p: big.p } : null, iv: iv ? iv * 100 : null, range: move == null ? null : { pct: move, lo: S * (1 - move / 100), hi: S * (1 + move / 100) } };
  });
}

// Contract-level open interest (±8 %, ≤ 45 days) for the overnight ΔOI file.
function oiMap(chain, nowMs) {
  const out = {};
  for (const o of chain.legs || []) {
    if (!o.expIso || !(o.K > 0) || Math.abs(o.K / chain.spot - 1) > 0.08) continue;
    const dd = yearsTo(o.expIso, nowMs) * 365; if (dd <= 0 || dd > 45) continue;
    out[o.expIso + "|" + o.cp + "|" + o.K] = o.oi || 0;
  }
  return out;
}

module.exports = { oiMap, expiriesOf, BAND, PUSH, PUSH_BY, DECIDE_AFTER, DISLOCATED, RULE_BAR, ladderOf, flipOf, featuresOf, readTerrain, flowOf, rewriteOf, vwap, findPush, expectedShare, verdictOf, forwardCount, ivBuckets, median };
