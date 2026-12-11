// QuantSignal parity pages (/api/p/*): Macro Fundamentals, Macro Quants, Macro Blocks, Cohort Review, Connors strategies,
// 2000-series market-shock panel. Every number is computed here from free public data:
//   daily closes — Yahoo v8 spark (1y/2y, batches of 20, cached 10 min); intraday — Yahoo spark 1d/1m;
//   quotes (50/200-day averages, forward/TTM EPS, day high/low) — Yahoo v7 via terminal-api.quotes;
//   Treasury curve — Treasury.gov CSV; M2 — FRED (needs FRED_API_KEY when the keyless CSV times out).
// Rules (stage, regime, ratings, signal conditions) are written out in METHOD and shown on each page.
"use strict";
const keyless = require("./keyless");
const send = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); };
const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;
const sd = a => { const m = mean(a); return a.length > 1 ? Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)) : null; };
const median = a => { const b = a.filter(Number.isFinite).sort((x, y) => x - y); return b.length ? (b.length % 2 ? b[(b.length - 1) / 2] : (b[b.length / 2 - 1] + b[b.length / 2]) / 2) : null; };
const r2 = v => v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100;

const SECTORS = [
  ["Technology", "XLK", "AAPL MSFT NVDA AVGO ORCL CRM AMD ADBE CSCO INTC"],
  ["Aerospace & Space", "ITA", "LMT RTX BA NOC GD LHX TDG HWM RKLB"],
  ["Industrials", "XLI", "GE CAT HON UNP DE ETN UPS WM"],
  ["Energy", "XLE", "XOM CVX COP EOG SLB OXY PSX MPC"],
  ["Utilities", "XLU", "NEE SO DUK CEG VST AEP SRE D"],
  ["Basic Materials", "XLB", "LIN SHW APD FCX NEM ECL NUE DOW"],
  ["Consumer Cyclical", "XLY", "AMZN TSLA HD MCD NKE LOW SBUX BKNG"],
  ["Real Estate", "XLRE", "PLD AMT EQIX WELL SPG O PSA CCI"],
  ["Healthcare", "XLV", "LLY UNH JNJ ABBV MRK TMO ABT ISRG"],
  ["Communication Services", "XLC", "META GOOGL NFLX DIS TMUS VZ T CMCSA"],
  ["Consumer Defensive", "XLP", "WMT COST PG KO PEP PM MDLZ CL"],
  ["Financial Services", "XLF", "JPM BAC WFC GS MS V MA BLK"],
  ["Crypto & Digital Assets", "IBIT", "COIN MSTR MARA RIOT HOOD CLSK"],
].map(([name, etf, m]) => ({ name, etf, members: m.split(" ") }));
const INDUSTRIES = ({ SMH: "Semiconductors", IGV: "Software", XBI: "Biotech", XPH: "Pharma", IHI: "Medical Devices", ITA: "Aerospace & Defense",
  KRE: "Regional Banks", KIE: "Insurance", REM: "Mortgage REITs", XHB: "Homebuilders", XRT: "Retail", JETS: "Airlines", TAN: "Solar", URA: "Uranium",
  COPX: "Copper Miners", GDX: "Gold Miners", SIL: "Silver Miners", XME: "Metals & Mining", LIT: "Lithium & Battery", XOP: "Oil & Gas E&P", OIH: "Oil Services",
  AMLP: "Midstream", IYT: "Transportation", PAVE: "Infrastructure", HACK: "Cybersecurity", SKYY: "Cloud", FDN: "Internet", BOTZ: "Robotics & AI",
  PEJ: "Leisure & Entertainment", PBJ: "Food & Beverage", BLOK: "Blockchain", ARKK: "Disruptive Growth" });
const MACRO = ["SPY", "IWM", "RSP", "^VIX", "^VIX3M", "^TNX", "^IRX", "^FVX", "HYG", "IEF", "LQD", "TIP", "DX-Y.NYB", "CL=F", "HG=F", "GC=F"];
const CONNORS_ETF = "SPY QQQ IWM DIA XLK XLF XLE XLV XLY XLP XLI XLU XLB SMH".split(" ");
const CONNORS_ONE = "AAPL MSFT NVDA AMZN META GOOGL TSLA AVGO JPM XOM LLY UNH COST HD".split(" ");

// ---------- data layer ----------
const sparkCache = new Map();
async function yh(path) { const c = await keyless._yahooCrumb(); return keyless._fetchJson("https://query1.finance.yahoo.com" + path + "&crumb=" + encodeURIComponent(c.crumb), 20000, { Cookie: c.cookie }, 2); }
async function closes(symbols, range = "1y", interval = "1d", ttl = 10 * 60e3) {
  const want = [...new Set(symbols)], key = s => range + interval + s, stale = want.filter(s => { const c = sparkCache.get(key(s)); return !c || Date.now() - c.at > ttl; });
  const batches = []; for (let i = 0; i < stale.length; i += 20) batches.push(stale.slice(i, i + 20));
  await Promise.all(batches.map(async b => { try { const j = await yh("/v8/finance/spark?range=" + range + "&interval=" + interval + "&symbols=" + encodeURIComponent(b.join(",")));
    for (const s of b) { const r = j[s]; if (!r || !r.close) continue; const t = [], c = []; r.close.forEach((v, i) => { if (v != null) { t.push(r.timestamp[i] * 1000); c.push(v); } }); if (c.length) sparkCache.set(key(s), { at: Date.now(), v: { t, c, prev: r.chartPreviousClose ?? r.previousClose ?? null } }); } } catch { /* keep last good */ } }));
  return Object.fromEntries(want.map(s => [s, sparkCache.get(key(s)) ? sparkCache.get(key(s)).v : null]));
}
let quotesFn = (syms) => require("./terminal-api").quotes(syms);
const ret = (c, n, end = c.length - 1) => end - n >= 0 ? (c[end] / c[end - n] - 1) * 100 : null;
const sma = (c, n, end = c.length - 1) => end - n + 1 >= 0 ? mean(c.slice(end - n + 1, end + 1)) : null;
function rsiSeries(c, n) { const out = new Array(c.length).fill(null); let g = 0, l = 0; for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0);
  if (i <= n) { g += up / n; l += dn / n; if (i === n) out[i] = l ? 100 - 100 / (1 + g / l) : 100; } else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; out[i] = l ? 100 - 100 / (1 + g / l) : 100; } } return out; }

// Stage rule (applied to a sector proxy's daily closes, RS vs SPY over 21 sessions):
//   Ignition     close > SMA50, and 10 sessions ago close ≤ SMA50 (fresh reclaim), RS21 rising
//   Expansion    close > SMA50 > SMA200 and RS21 > 0
//   Mature       close > SMA50 but RS21 ≤ 0 or SMA50 ≤ SMA200
//   Deterioration close < SMA50 and SMA50 > SMA200
//   Decline      close < SMA50 < SMA200
function stageAt(c, spy, i) {
  const s50 = sma(c, 50, i), s200 = sma(c, 200, i) ?? sma(c, Math.min(150, i + 1), i), rs = ret(c, 21, i) - ret(spy, 21, i), rsPrev = ret(c, 21, i - 5) - ret(spy, 21, i - 5);
  if (s50 == null || !Number.isFinite(rs)) return null;
  const above = c[i] > s50, wasBelow = i >= 10 && c[i - 10] <= sma(c, 50, i - 10);
  if (above && wasBelow && rs > rsPrev) return "Ignition";
  if (above && s50 > s200 && rs > 0) return "Expansion";
  if (above) return "Mature";
  return s50 > s200 ? "Deterioration" : "Decline";
}
function rsBlock(c, spy) { const n = c.length - 1, m = spy.length - 1; if (n < 45 || m < 45) return null;
  const rsNow = ret(c, 21) - ret(spy, 21), rsThen = ret(c, 21, n - 20) - ret(spy, 21, m - 20);
  return { rsNow: r2(rsNow), dRS: r2(rsNow - rsThen), rsThen: r2(rsThen), r21: r2(ret(c, 21)), r63: r2(ret(c, 63)), last: c[n] }; }

// ---------- macro (fundamentals + quants + cohort) ----------
let macroMemo = { at: 0, v: null };
async function macro() {
  if (macroMemo.v && Date.now() - macroMemo.at < 60e3) return macroMemo.v;
  const names = SECTORS.flatMap(s => s.members), syms = [...new Set([...names, ...SECTORS.map(s => s.etf), ...Object.keys(INDUSTRIES), ...MACRO])];
  const [cl, qs] = await Promise.all([closes(syms, "1y"), quotesFn ? quotesFn([...names, ...SECTORS.map(s => s.etf), "^VIX"]).catch(() => []) : []]);
  const spy = cl.SPY && cl.SPY.c; if (!spy || spy.length < 120) throw new Error("SPY history unavailable from Yahoo spark");
  const q = Object.fromEntries((qs || []).filter(x => x && x.last != null).map(x => [x.s, x]));
  // align member series to SPY length for history work (same exchange calendar; drop names with short history)
  const aligned = s => cl[s] && cl[s].c.length >= spy.length - 3 ? cl[s].c.slice(-Math.min(cl[s].c.length, spy.length)) : null;
  const spyA = n => spy.slice(-n);
  // breadth: % of members above their 50-day SMA (computed from closes); dispersion: cross-sectional st.dev of 21-day returns
  const breadthAt = (list, back = 0) => { const v = list.map(s => { const c = aligned(s); if (!c) return null; const i = c.length - 1 - back; const m = sma(c, 50, i); return m == null ? null : c[i] > m ? 1 : 0; }).filter(x => x != null); return v.length ? 100 * mean(v) : null; };
  const dispAt = back => sd(names.map(s => { const c = aligned(s); return c ? ret(c, 21, c.length - 1 - back) : null; }).filter(Number.isFinite));
  const dispHist = []; for (let b = 0; b < 120; b++) { const d = dispAt(b); if (d != null) dispHist.push(d); }
  const disp = dispHist[0], dispPct = dispHist.length ? 100 * dispHist.filter(x => x <= disp).length / dispHist.length : null;
  const breadth = breadthAt(names), breadth5 = breadthAt(names, 5);
  const vixC = cl["^VIX"] && cl["^VIX"].c, vix = (q["^VIX"] && q["^VIX"].last) || (vixC && vixC.at(-1));
  let regime, why;
  if (vix >= 28) { regime = "MACRO SHOCK"; why = "VIX " + vix.toFixed(1) + " ≥ 28"; }
  else if (breadth >= 60) { regime = "BROAD PARTICIPATION"; why = "breadth " + breadth.toFixed(0) + "% ≥ 60% and VIX < 28"; }
  else if (dispPct >= 50) { regime = "NARROW ROTATION"; why = "breadth " + breadth.toFixed(0) + "% < 60%, dispersion at " + dispPct.toFixed(0) + "th pct of 120 sessions (≥ 50th)"; }
  else { regime = "QUIET CORRELATED"; why = "breadth " + breadth.toFixed(0) + "% < 60%, dispersion at " + dispPct.toFixed(0) + "th pct (< 50th)"; }
  const sectors = SECTORS.map(S => {
    const c = cl[S.etf] && cl[S.etf].c; const rs = c ? rsBlock(c, spy) : null;
    const eps = median(S.members.map(m => q[m] && q[m].epsF && q[m].epsT > 0 ? (q[m].epsF / q[m].epsT - 1) * 100 : null));
    const br = breadthAt(S.members);
    const n = c ? c.length - 1 : 0, stage = c ? stageAt(c.slice(-spy.length), spy.slice(-Math.min(c.length, spy.length)), Math.min(c.length, spy.length) - 1) : null;
    // score = 1 + RS63/10 + (breadth−50)/50 + clamp(EPS growth,−30,30)/60   (≈ 0..2.5; higher = stronger)
    const rs63 = c ? ret(c, 63) - ret(spy, 63) : null;
    const score = rs63 == null ? null : 1 + rs63 / 10 + ((br ?? 50) - 50) / 50 + Math.max(-30, Math.min(30, eps ?? 0)) / 60;
    const day = q[S.etf] ? q[S.etf].pct : null;
    return { name: S.name, etf: S.etf, n: S.members.length, stage, eps: r2(eps), breadth: r2(br), score: r2(score), rs63: r2(rs63), day: r2(day), ...(rs || {}),
      members: S.members.map(m => { const mc = cl[m] && cl[m].c; return { s: m, last: q[m] ? q[m].last : mc && mc.at(-1), pct: q[m] ? r2(q[m].pct) : null, r21: mc ? r2(ret(mc, 21)) : null, above50: mc ? mc.at(-1) > sma(mc, 50) : null }; }) };
  });
  const inds = Object.entries(INDUSTRIES).map(([s, name]) => { const c = cl[s] && cl[s].c; const r = c ? rsBlock(c, spy) : null; return r ? { s, name, ...r } : null; }).filter(Boolean);
  const rotIn = inds.filter(x => x.dRS > 0).sort((a, b) => b.dRS - a.dRS).slice(0, 8);
  const rotOut = inds.filter(x => x.dRS < 0).sort((a, b) => a.dRS - b.dRS).slice(0, 8);
  const emerging = inds.filter(x => x.rsNow > 0 && x.rsThen <= 0).sort((a, b) => b.dRS - a.dRS).slice(0, 8);
  // breakout watchlist: members of sectors with dRS > 0 whose close is within 3% of the 60-session closing high and above SMA50
  const leading = new Set(sectors.filter(s => s.dRS > 0).map(s => s.name));
  const breakouts = [];
  for (const S of sectors) for (const m of S.members) { const c = cl[m.s] && cl[m.s].c; if (!c || c.length < 61) continue; const hi = Math.max(...c.slice(-61, -1)), last = m.last ?? c.at(-1), d = (last / hi - 1) * 100, s50 = sma(c, 50);
    if (d >= -3 && last > s50) { const r = rsBlock(c, spy); breakouts.push({ s: m.s, sector: S.name, last, toHigh: r2(d), r21: r ? r.r21 : null, rsNow: r ? r.rsNow : null, vs50: r2((last / s50 - 1) * 100), leading: leading.has(S.name), state: d >= 0 ? "BREAKOUT" : "NEAR HIGH" }); } }
  breakouts.sort((a, b) => (b.leading - a.leading) || (b.toHigh - a.toHigh));
  // cohort wave ledger: stage transitions per sector over the last 126 sessions
  const ledger = [], board = [];
  for (const S of SECTORS) { const c = cl[S.etf] && cl[S.etf].c; if (!c) continue; const L = Math.min(c.length, spy.length), cc = c.slice(-L), ss = spy.slice(-L); let prev = null, since = null;
    for (let i = Math.max(205, L - 126); i < L; i++) { const st = stageAt(cc, ss, i); if (st && st !== prev) { if (prev) ledger.push({ date: new Date(cl.SPY.t[cl.SPY.t.length - L + i]).toISOString().slice(0, 10), sector: S.name, etf: S.etf, from: prev, to: st, px: cc[i] }); prev = st; since = i; } }
    board.push({ sector: S.name, etf: S.etf, stage: prev, days: since == null ? null : L - 1 - since, rsNow: r2(ret(cc, 21) - ret(ss, 21)), r63: r2(ret(cc, 63)) }); }
  ledger.sort((a, b) => b.date.localeCompare(a.date));
  // $100k cohort allocation rubric: Ignition 30%, Expansion 40%, Mature 15% split equally inside each stage; the rest (and any empty stage) stays cash
  const W = { Ignition: 30, Expansion: 40, Mature: 15 }, alloc = [];
  for (const [st, w] of Object.entries(W)) { const g = board.filter(b => b.stage === st); for (const b of g) alloc.push({ sector: b.sector, etf: b.etf, stage: st, pct: r2(w / g.length), usd: Math.round(1000 * w / g.length) }); }
  const cash = 100 - alloc.reduce((s, a) => s + a.pct, 0);
  const v = { at: new Date().toISOString(), regime, why, breadth: r2(breadth), breadth5: r2(breadth5), dispersion: r2(disp), dispPct: r2(dispPct), vix: r2(vix), universe: names.length,
    sectors, rotIn, rotOut, emerging, breakouts: breakouts.slice(0, 25), board, ledger: ledger.slice(0, 60), alloc, cash: r2(cash), m2: await Promise.race([m2(), new Promise(r => setTimeout(() => r({ ok: false, error: "FRED M2 still loading (slow upstream) — shown on the next refresh." }), 6000))]), source: "Yahoo spark daily closes + Yahoo v7 quotes" };
  macroMemo = { at: Date.now(), v }; return v;
}
async function m2() { try { const f = await keyless.fred("M2SL"); const rows = f.rows || []; if (rows.length < 14) throw new Error("short"); const L = rows.at(-1), y = rows.at(-13), m = rows.at(-2); const hi = Math.max(...rows.slice(-36).map(r => r.v));
  return { ok: true, asOf: L.d, level: L.v, yoy: r2((L.v / y.v - 1) * 100), mom: r2((L.v / m.v - 1) * 100), atHigh: L.v >= hi, source: f.source }; } catch (e) { return { ok: false, error: "FRED M2SL unavailable (" + String(e.message).slice(0, 80) + "). Set FRED_API_KEY (free) on Netlify to enable." }; } }

// ---------- macro blocks ----------
async function blocks() {
  const cl = await closes(MACRO, "1y"); const [ust, mm] = await Promise.all([keyless.treasury().catch(() => null), Promise.race([m2(), new Promise(r => setTimeout(() => r({ ok: false, error: "FRED M2 still loading (slow upstream) — shown on the next refresh." }), 6000))])]);
  const C = s => cl[s] && cl[s].c, T = s => cl[s] && cl[s].t.at(-1);
  const chg = (s, n, back = 0) => { const c = C(s); return c ? ret(c, n, c.length - 1 - back) : null; };
  const bp = (s, n, back = 0) => { const c = C(s); if (!c) return null; const i = c.length - 1 - back; return (c[i] - c[i - n]) * 100; };   // Yahoo yield indices are in %; ×100 = bp
  const ratio = (a, b, n, back = 0) => { const x = C(a), y = C(b); if (!x || !y) return null; const L = Math.min(x.length, y.length), xa = x.slice(-L), ya = y.slice(-L), i = L - 1 - back; return (xa[i] / ya[i] / (xa[i - n] / ya[i - n]) - 1) * 100; };
  const vixMed = C("^VIX") ? median(C("^VIX").slice(-252)) : null;
  const state = back => ({
    growth: (() => { const cg = ratio("HG=F", "GC=F", 20, back), sm = ratio("IWM", "SPY", 20, back); if (cg == null) return null; const s = cg + sm; return { v: s, label: s > 1 ? "firming" : s < -1 ? "softening" : "steady", detail: "copper/gold 20d " + r2(cg) + "% · IWM/SPY 20d " + r2(sm) + "%" }; })(),
    inflation: (() => { const be = ratio("TIP", "IEF", 20, back), oil = chg("CL=F", 20, back); if (be == null) return null; return { v: be, label: be > 0.3 || oil > 8 ? "heating" : be < -0.3 && oil < 0 ? "easing" : "sticky", detail: "TIP/IEF 20d " + r2(be) + "% (breakeven proxy) · WTI 20d " + r2(oil) + "%" }; })(),
    rates: (() => { const d = bp("^TNX", 20, back), d5 = bp("^TNX", 5, back); if (d == null) return null; return { v: d, label: d > 15 ? "rising" : d < -15 ? "falling" : "mixed", detail: "10Y 20d " + r2(d) + " bp · 5d " + r2(d5) + " bp" }; })(),
    credit: (() => { const r = ratio("HYG", "IEF", 20, back); if (r == null) return null; return { v: r, label: r < -1 ? "widening" : r > 1 ? "tightening" : "stable", detail: "HYG/IEF 20d " + r2(r) + "% (falling = spreads widening)" }; })(),
    dollar: (() => { const d = chg("DX-Y.NYB", 20, back); if (d == null) return null; return { v: d, label: d > 1.5 ? "strengthening" : d < -1.5 ? "weakening" : "flat", detail: "DXY 20d " + r2(d) + "%" }; })(),
    stress: (() => { const c = C("^VIX"); if (!c) return null; const v = c[c.length - 1 - back], t3 = C("^VIX3M"), term = t3 ? v / t3[t3.length - 1 - back] : null; return { v, label: v > vixMed * 1.25 || term > 1 ? "elevated" : v < vixMed * 0.9 ? "lower than average" : "average", detail: "VIX " + r2(v) + " vs 1y median " + r2(vixMed) + (term ? " · VIX/VIX3M " + term.toFixed(2) : "") }; })(),
  });
  const now = state(0), then = state(5);
  const policy = ust && ust.m3 != null && ust.y2 != null ? { label: ust.y2 - ust.m3 < -0.25 ? "cuts priced" : ust.y2 - ust.m3 > 0.25 ? "hikes priced" : "little change", detail: "2Y " + ust.y2 + "% − 3M bill " + ust.m3 + "% = " + r2((ust.y2 - ust.m3) * 100) + " bp (market-implied path over 2y)", asOf: ust.asOf } : null;
  const chips = [["growth", now.growth], ["inflation", now.inflation], ["policy", policy], ["rates", now.rates], ["credit", now.credit], ["M2", mm.ok ? { label: mm.yoy > 0 ? "expanding" : "contracting", detail: "M2 YoY " + mm.yoy + "%" } : null], ["dollar", now.dollar], ["stress", now.stress]];
  const changed = Object.keys(now).filter(k => now[k] && then[k] && now[k].label !== then[k].label).map(k => ({ block: k, from: then[k].label, to: now[k].label }));
  const flags = [];
  const t3 = C("^VIX3M"), vx = C("^VIX"); if (vx && t3 && vx.at(-1) / t3.at(-1) > 1) flags.push("VIX term structure inverted (VIX/VIX3M " + (vx.at(-1) / t3.at(-1)).toFixed(2) + " > 1)");
  const hy5 = ratio("HYG", "IEF", 5); if (hy5 != null && hy5 < -1.5) flags.push("Credit: HYG/IEF −" + Math.abs(r2(hy5)) + "% in 5 sessions");
  const y5 = bp("^TNX", 5); if (y5 != null && Math.abs(y5) > 20) flags.push("10Y moved " + r2(y5) + " bp in 5 sessions");
  const dx = chg("DX-Y.NYB", 20); if (dx != null && dx > 3) flags.push("Dollar +" + r2(dx) + "% in 20 sessions");
  const oil = chg("CL=F", 5); if (oil != null && Math.abs(oil) > 8) flags.push("WTI " + r2(oil) + "% in 5 sessions");
  if (ust && ust.y10 != null && ust.y2 != null && ust.y10 < ust.y2) flags.push("Curve inverted: 10Y " + ust.y10 + "% < 2Y " + ust.y2 + "%");
  const series = (s, n = 120) => C(s) ? C(s).slice(-n).map(r2) : null;
  const cards = [
    { id: "1", title: "Growth", q: "Is the economy firming or softening?", st: now.growth, rows: [["Copper (HG=F)", C("HG=F") && C("HG=F").at(-1)], ["Gold (GC=F)", C("GC=F") && C("GC=F").at(-1)], ["IWM 20d %", chg("IWM", 20)], ["SPY 20d %", chg("SPY", 20)], ["RSP/SPY 20d %", ratio("RSP", "SPY", 20)]], spark: series("HG=F"), fresh: T("HG=F") },
    { id: "2", title: "Inflation", q: "Is price pressure sticky?", st: now.inflation, rows: [["TIP/IEF 20d %", ratio("TIP", "IEF", 20)], ["TIP/IEF 60d %", ratio("TIP", "IEF", 60)], ["WTI", C("CL=F") && C("CL=F").at(-1)], ["WTI 20d %", chg("CL=F", 20)]], spark: series("CL=F"), fresh: T("TIP") },
    { id: "3", title: "Fed & expectations", q: "What is the market pricing for policy?", st: policy, rows: ust ? [["3M bill %", ust.m3], ["2Y %", ust.y2], ["2Y − 3M bp", r2((ust.y2 - ust.m3) * 100)], ["13w (^IRX) %", C("^IRX") && C("^IRX").at(-1)]] : [], spark: series("^IRX"), fresh: ust ? Date.parse(ust.asOf) : null },
    { id: "4", title: "Treasury yields", q: "Where are long rates going?", st: now.rates, rows: [["10Y %", C("^TNX") && C("^TNX").at(-1)], ["5Y %", C("^FVX") && C("^FVX").at(-1)], ["10Y 20d bp", bp("^TNX", 20)], ["10Y − 2Y bp", ust && C("^TNX") ? r2((C("^TNX").at(-1) - ust.y2) * 100) : null], ["30Y % (UST)", ust && ust.y30]], spark: series("^TNX"), fresh: T("^TNX") },
    { id: "5", title: "Credit", q: "Is credit stress building?", st: now.credit, rows: [["HYG", C("HYG") && C("HYG").at(-1)], ["HYG/IEF 20d %", ratio("HYG", "IEF", 20)], ["LQD/IEF 20d %", ratio("LQD", "IEF", 20)]], spark: series("HYG"), fresh: T("HYG") },
    { id: "6", title: "Liquidity (M2)", q: "Is money supply growing?", st: mm.ok ? { label: mm.yoy > 0 ? "expanding" : "contracting", detail: "FRED M2SL" } : null, rows: mm.ok ? [["M2 $bn", mm.level], ["YoY %", mm.yoy], ["MoM %", mm.mom], ["At 3y high", mm.atHigh ? "yes" : "no"]] : [], err: mm.ok ? null : mm.error, fresh: mm.ok ? Date.parse(mm.asOf) : null },
    { id: "7", title: "Dollar", q: "Is the dollar a headwind?", st: now.dollar, rows: [["DXY", C("DX-Y.NYB") && C("DX-Y.NYB").at(-1)], ["20d %", chg("DX-Y.NYB", 20)], ["60d %", chg("DX-Y.NYB", 60)]], spark: series("DX-Y.NYB"), fresh: T("DX-Y.NYB") },
    { id: "8", title: "Stress", q: "Is fear above normal?", st: now.stress, rows: [["VIX", vx && vx.at(-1)], ["VIX3M", t3 && t3.at(-1)], ["VIX/VIX3M", vx && t3 ? vx.at(-1) / t3.at(-1) : null], ["1y median VIX", vixMed]], spark: series("^VIX"), fresh: T("^VIX") },
  ].map(c => ({ ...c, rows: c.rows.map(([k, v]) => [k, typeof v === "number" ? r2(v) : v]), fresh: c.fresh ? new Date(c.fresh).toISOString() : null }));
  return { at: new Date().toISOString(), chips: chips.map(([k, s]) => ({ k, label: s ? s.label : "n/a", detail: s ? s.detail : "source unavailable" })), changed, flags, cards, source: "Yahoo daily closes, Treasury.gov curve, FRED M2" };
}

// ---------- Connors-style mean-reversion strategies ----------
// Each strategy = entry conditions (all must hold on the signal bar's close) + exit rule; trade from that close to the exit close, max 10 sessions.
const STRATS = [
  { id: "RSI2", name: "RSI(2) pullback", side: "long", conds: [["close > SMA200", (c, i, x) => c[i] > x.s200[i]], ["RSI(2) < 10", (c, i, x) => x.r2[i] < 10]], exit: (c, i, x) => c[i] > x.s5[i], exitTxt: "close > SMA5" },
  { id: "CRSI", name: "Cumulative RSI(2)", side: "long", conds: [["close > SMA200", (c, i, x) => c[i] > x.s200[i]], ["RSI2 today + yesterday < 35", (c, i, x) => x.r2[i] + x.r2[i - 1] < 35]], exit: (c, i, x) => x.r2[i] > 65, exitTxt: "RSI(2) > 65" },
  { id: "D7", name: "Double 7s", side: "long", conds: [["close > SMA200", (c, i, x) => c[i] > x.s200[i]], ["close = 7-day low", (c, i) => c[i] <= Math.min(...c.slice(i - 6, i + 1))]], exit: (c, i) => c[i] >= Math.max(...c.slice(i - 6, i + 1)), exitTxt: "close = 7-day high" },
  { id: "R3", name: "R3 (3 falling RSI)", side: "long", conds: [["close > SMA200", (c, i, x) => c[i] > x.s200[i]], ["RSI2 falling 3 days, first < 60", (c, i, x) => x.r2[i] < x.r2[i - 1] && x.r2[i - 1] < x.r2[i - 2] && x.r2[i - 2] < 60], ["RSI(2) < 10", (c, i, x) => x.r2[i] < 10]], exit: (c, i, x) => x.r2[i] > 70, exitTxt: "RSI(2) > 70" },
  { id: "PB", name: "%b 3-day low", side: "long", conds: [["close > SMA200", (c, i, x) => c[i] > x.s200[i]], ["%b < 0.2 for 3 days", (c, i, x) => x.pb[i] < 0.2 && x.pb[i - 1] < 0.2 && x.pb[i - 2] < 0.2]], exit: (c, i, x) => x.pb[i] > 0.8, exitTxt: "%b > 0.8" },
  { id: "RSI2S", name: "RSI(2) rip fade", side: "short", conds: [["close < SMA200", (c, i, x) => c[i] < x.s200[i]], ["RSI(2) > 90", (c, i, x) => x.r2[i] > 90]], exit: (c, i, x) => c[i] < x.s5[i], exitTxt: "close < SMA5" },
  { id: "D7S", name: "Double 7s short", side: "short", conds: [["close < SMA200", (c, i, x) => c[i] < x.s200[i]], ["close = 7-day high", (c, i) => c[i] >= Math.max(...c.slice(i - 6, i + 1))]], exit: (c, i) => c[i] <= Math.min(...c.slice(i - 6, i + 1)), exitTxt: "close = 7-day low" },
];
function indicators(c) { const n = c.length, s200 = new Array(n).fill(null), s5 = new Array(n).fill(null), pb = new Array(n).fill(null);
  for (let i = 0; i < n; i++) { if (i >= 199) s200[i] = sma(c, 200, i); if (i >= 4) s5[i] = sma(c, 5, i); if (i >= 19) { const w = c.slice(i - 19, i + 1), m = mean(w), s = sd(w); pb[i] = s ? (c[i] - (m - 2 * s)) / (4 * s) : 0.5; } }
  return { s200, s5, pb, r2: rsiSeries(c, 2) }; }
let connMemo = { at: 0, v: null };
async function connors() {
  if (connMemo.v && Date.now() - connMemo.at < 5 * 60e3) return connMemo.v;
  const cl = await closes([...CONNORS_ETF, ...CONNORS_ONE], "2y", "1d", 15 * 60e3);
  const trades = [], now = [];
  for (const sym of [...CONNORS_ETF, ...CONNORS_ONE]) { const d = cl[sym]; if (!d || d.c.length < 260) continue; const c = d.c, x = indicators(c), uni = CONNORS_ETF.includes(sym) ? "ETF" : "Single";
    for (const S of STRATS) { const ok = i => S.conds.map(([, f]) => !!f(c, i, x));
      for (let i = 202; i < c.length - 1; i++) { if (!ok(i).every(Boolean)) continue; let j = i + 1; while (j < c.length - 1 && j - i < 10 && !S.exit(c, j, x)) j++;
        if (j === c.length - 1 && !S.exit(c, j, x) && j - i < 10) break;   // still open
        const r = (c[j] / c[i] - 1) * 100 * (S.side === "short" ? -1 : 1); trades.push({ sym, uni, st: S.id, side: S.side, in: new Date(d.t[i]).toISOString().slice(0, 10), out: new Date(d.t[j]).toISOString().slice(0, 10), days: j - i, r: r2(r) }); i = j; }
      const L = c.length - 1, f = ok(L), miss = S.conds.filter((_, k) => !f[k]).map(([t]) => t);
      if (miss.length <= 1) now.push({ sym, uni, st: S.id, name: S.name, side: S.side, state: miss.length ? "ONE AWAY" : "FIRING", missing: miss[0] || null, last: r2(c[L]), rsi2: r2(x.r2[L]), vs200: r2((c[L] / x.s200[L] - 1) * 100), pb: r2(x.pb[L]), exit: S.exitTxt }); } }
  const board = STRATS.map(S => { const t = trades.filter(x => x.st === S.id), w = t.filter(x => x.r > 0), gw = w.reduce((s, x) => s + x.r, 0), gl = -t.filter(x => x.r <= 0).reduce((s, x) => s + x.r, 0);
    const byUni = u => { const a = t.filter(x => x.uni === u); return { n: a.length, avg: r2(mean(a.map(x => x.r))) }; };
    const curve = []; let cum = 0; for (const x of [...t].sort((a, b) => a.out.localeCompare(b.out))) { cum += x.r; curve.push([x.out, r2(cum)]); }
    return { id: S.id, name: S.name, side: S.side, rules: S.conds.map(([k]) => k).join(" AND "), exit: S.exitTxt + " or 10 sessions", n: t.length, win: t.length ? r2(100 * w.length / t.length) : null, avg: r2(mean(t.map(x => x.r))), pf: gl ? r2(gw / gl) : null, avgDays: r2(mean(t.map(x => x.days))), total: r2(cum), etf: byUni("ETF"), single: byUni("Single"), curve }; });
  const v = { at: new Date().toISOString(), from: trades.length ? trades.map(t => t.in).sort()[0] : null, symbols: CONNORS_ETF.length + CONNORS_ONE.length, now, board, trades: trades.slice(-400).map(t => t.r), tradesBy: trades.map(t => [t.st, t.uni, t.r]), source: "Yahoo spark 2y daily closes; close-to-close, no costs or slippage" };
  connMemo = { at: Date.now(), v }; return v;
}

// ---------- 2000-series market shock (MD1 overview) ----------
// Shock Z   = mean over SPY & QQQ of  r_n / (σ1m · √n)  for n = 5, 10, 15 one-minute bars (σ1m = st.dev of today's 1-min returns)
// Breadth   = % of the ~105-name universe down > 1% today (WEAK) and % red at all (RED)
// Rebound   = for names whose day low is ≥ 1% under the prior close: (last − low) ÷ (prev − low); AVG and WORST; failure when AVG < 0.33
async function shock() {
  const names = SECTORS.flatMap(s => s.members);
  const [m1, qs] = await Promise.all([closes(["SPY", "QQQ"], "1d", "1m", 20e3), quotesFn ? quotesFn([...names, "^VIX", "^VIX3M"]) : []]);
  const z = n => { const v = ["SPY", "QQQ"].map(s => { const c = m1[s] && m1[s].c; if (!c || c.length < n + 10) return null; const rr = c.slice(1).map((x, i) => Math.log(x / c[i])), sg = sd(rr); return sg ? Math.log(c.at(-1) / c[c.length - 1 - n]) / (sg * Math.sqrt(n)) : null; }).filter(Number.isFinite); return v.length ? r2(mean(v)) : null; };
  const q = (qs || []).filter(x => x && x.last != null && x.prev);
  const dn = q.filter(x => names.includes(x.s));
  const weak = dn.length ? r2(100 * dn.filter(x => x.pct < -1).length / dn.length) : null, red = dn.length ? r2(100 * dn.filter(x => x.pct < 0).length / dn.length) : null;
  const rb = dn.filter(x => x.low && x.low <= x.prev * 0.99 && x.prev > x.low).map(x => (x.last - x.low) / (x.prev - x.low));
  const Z = { z5: z(5), z10: z(10), z15: z(15) }, worstZ = Math.min(...Object.values(Z).filter(Number.isFinite), 0);
  const vix = q.find(x => x.s === "^VIX"), v3 = q.find(x => x.s === "^VIX3M");
  const m1ok = worstZ > -2, m2ok = weak == null || weak < 40, m3ok = !rb.length || mean(rb) >= 0.33;
  const fails = [m1ok, m2ok, m3ok].filter(x => !x).length;
  return { at: new Date().toISOString(), market: fails === 0 ? "NORMAL" : fails === 1 ? "CAUTION" : "SHOCK", shockZ: Z, z1ok: m1ok, weak, red, z2ok: m2ok, rebound: { n: rb.length, avg: rb.length ? r2(mean(rb)) : null, worst: rb.length ? r2(Math.min(...rb)) : null }, z3ok: m3ok,
    vix: vix ? r2(vix.last) : null, vixTerm: vix && v3 ? r2(vix.last / v3.last) : null, universe: dn.length, source: "Yahoo 1-min spark (SPY, QQQ) + Yahoo quotes" };
}

const METHOD = {
  stage: "Ignition: close > SMA50 after being ≤ SMA50 ten sessions ago, with 21-day RS vs SPY rising. Expansion: close > SMA50 > SMA200 and RS21 > 0. Mature: above SMA50 otherwise. Deterioration: below SMA50 with SMA50 > SMA200. Decline: below both.",
  regime: "MACRO SHOCK if VIX ≥ 28; else BROAD PARTICIPATION if ≥ 60% of the ~105-name universe is above its SMA50; else NARROW ROTATION if cross-sectional dispersion of 21-day returns is at/above its 120-session median; else QUIET CORRELATED.",
  rotation: "rs_21 = 21-session return − SPY's. dRS = rs_21 now − rs_21 20 sessions ago. IN: dRS > 0; OUT: dRS < 0; Emerging: rs_21 crossed from ≤ 0 to > 0 over the 20 sessions.",
  score: "Sector score = 1 + RS63/10 + (breadth − 50)/50 + clamp(median forward-EPS growth, ±30)/60. Forward EPS growth = Yahoo epsForward ÷ epsTrailingTwelveMonths − 1 (revenue growth is not in the free quote feed).",
  allocation: "$100k rubric: Ignition 30%, Expansion 40%, Mature 15%, split equally inside each stage; Deterioration/Decline 0%; remainder cash.",
};

async function handle(req, res, url) {
  const p = url.pathname, run = async fn => { try { send(res, 200, { ...(await fn()), method: METHOD }); } catch (e) { send(res, 502, { error: e.message }); } };
  if (p === "/api/p/macro") return run(macro);
  if (p === "/api/p/blocks") return run(blocks);
  if (p === "/api/p/connors") return run(connors);
  if (p === "/api/p/shock") return run(shock);
  send(res, 404, { error: "unknown" });
}
function start(qfn) { quotesFn = qfn; }
module.exports = { handle, start, STRATS, _test: { stageAt, rsiSeries, indicators } };
