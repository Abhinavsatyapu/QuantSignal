// Builds every keyless portal page from Yahoo, Nasdaq, Treasury.gov, and CNN.
// Alpaca and Unusual Whales are not consulted. A missing public feed is named; numbers are not filled in.
"use strict";
const keyless = require("./keyless");
const math = require("./portal-math");
const lastgood = require("./lastgood");
const store = require("./store");
const feed = require("./feed");
const { nyParts } = require("./oms/simbroker");

const SECTORS = [["XLK", "Software & IT"], ["XLF", "Financials"], ["XLV", "Health Care"], ["XLE", "Energy"], ["XLI", "Industrials"], ["XLY", "Discretionary"], ["XLP", "Staples"], ["XLU", "Utilities"], ["XLB", "Materials"], ["XLRE", "Real Estate"], ["XLC", "Communication"]];
const NAMES = ["AAPL", "MSFT", "NVDA", "AMZN", "META", "GOOGL", "TSLA", "AVGO", "JPM", "UNH", "XOM", "JNJ", "LLY", "V", "MA", "COST", "HD", "PG", "BAC", "KO", "AMD", "NFLX", "CAT", "BA"];
const OPTS = ["SPY", "QQQ", "IWM", "AAPL", "MSFT", "NVDA", "TSLA", "AMZN", "META", "JPM", "XOM", "XLK", "XLF", "HYG", "TLT", "GLD"];
const VOL = ["^VIX", "^VVIX", "^VIX9D", "^VIX3M"];
const FUTURES = [["ES=F", "S&P fut"], ["NQ=F", "Nasdaq fut"], ["RTY=F", "Russell fut"], ["YM=F", "Dow fut"], ["DX-Y.NYB", "DXY"]];
const CHARTS = [...new Set(["SPY", "QQQ", "IWM", "DIA", "TLT", "IEF", "HYG", "GLD", "USO", "UUP", ...VOL, ...FUTURES.map(f => f[0]), ...SECTORS.map(s => s[0]), ...NAMES, ...OPTS])];
const OPT_SYMS = [...new Set([...OPTS, ...NAMES])];

const state = { at: 0, running: null, error: null, data: null, priorGex: {} };

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const k = i++;
      try { out[k] = await fn(items[k]); } catch (e) { out[k] = { symbol: items[k], error: e.message }; }
    }
  }
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}
const okChart = c => c && Array.isArray(c.bars) && c.bars.length;
const okOpt = o => o && o.spot > 0 && (o.calls || o.puts);

function fredBrief(pack) {
  if (!pack) return "not requested";
  if (pack.rows && pack.rows.length) return pack.id + " as of " + pack.asOf + (pack.stale ? " (cached last-good)" : "");
  return pack.error || "unavailable";
}
async function refresh() {
  if (state.data && Date.now() - state.at < (marketHours() ? 14e3 : 60e3)) return state.data;     // live: prices re-read every 15 s while a US session is open
  if (state.running) return state.data || state.running;
  const job = (async () => {
    const [charts, opts, fear, curve, fredHy, fredCpi, fredM2] = await Promise.all([
      pool(CHARTS, 6, s => keyless.chart(s, "2y", "1d")),
      pool(OPT_SYMS, 4, s => keyless.options(s)),
      keyless.fearGreed().catch(e => ({ error: e.message, source: "CNN Fear & Greed" })),
      keyless.treasury().catch(e => ({ error: e.message, source: "Treasury.gov" })),
      keyless.fred("BAMLH0A0HYM2"),
      keyless.fred("CPIAUCSL"),
      keyless.fred("M2SL"),
    ]);
    const bar = Object.fromEntries(charts.filter(okChart).map(c => [c.symbol, c.bars]));
    const price = Object.fromEntries(charts.filter(okChart).map(c => [c.symbol, c.price]));
    const chains = opts.filter(okOpt);
    const gex = chains.map(math.gexOf).filter(Boolean);
    const gexBy = Object.fromEntries(gex.map(g => [g.symbol, g]));
    const built = assemble({ bar, price, chains, gex, gexBy, fear, curve, fredHy, fredCpi, fredM2, prior: state.priorGex, chartErrors: charts.filter(c => c && c.error), optErrors: opts.filter(o => o && o.error) });
    for (const g of gex) state.priorGex[g.symbol] = { norm: g.norm, spot: g.spot };
    state.data = built;
    state.at = Date.now();
    state.error = null;
    lastgood.set("portal-snapshot", built);
    // Postgres copy: a cold start on a new instance shows the last real pass at once instead of empty pages.
    store.saveCache("portal-snapshot", built, state.at).catch(() => {});
    store.saveCache("portal-health", health(built), state.at).catch(() => {});
    return built;
  })().catch(e => { state.error = e.message; if (state.data) return state.data; throw e; }).finally(() => { if (state.running === job) state.running = null; });
  state.running = job;
  if (state.data) { job.catch(() => {}); return state.data; }
  return job;
}

function rowPx(symbol, bar, price) {
  const bars = bar[symbol];
  if (!bars) return null;
  const done = math.volumeBars(bars);
  const sessionBar = (done.length ? done : bars).at(-1);
  return { symbol, last: price[symbol] || bars.at(-1).c, d1: math.dayChange(bars), d5: math.retN(bars, 5), d20: math.retN(bars, 20), d60: math.retN(bars, 60), rvol: math.rvol(bars), vel: math.flowVelocity(bars), day: sessionBar.d, partial: !!bars.at(-1).partial };
}
function yoy(rows) {
  if (!rows || rows.length < 13) return null;
  const a = rows.at(-1).v, b = rows.at(-13).v;
  return b ? (a / b - 1) * 100 : null;
}
function paperSize(last) {
  if (!(last > 0)) return null;
  const riskUsd = 250, stopPct = 2;
  const shares = Math.max(1, Math.floor(riskUsd / (last * stopPct / 100)));
  return { riskUsd, stopPct, shares, notional: +(shares * last).toFixed(2), note: "Paper sketch: $250 risk and a 2% stop. Nothing is sent." };
}

function assemble(src) {
  const { bar, price, chains, gex, gexBy, fear, curve, fredHy, fredCpi, fredM2, prior } = src;
  const spy = bar.SPY;
  const macroNames = [["SPY", "SPY"], ["QQQ", "QQQ"], ["IWM", "IWM"], ["DIA", "DIA"], ["TLT", "TLT"], ["HYG", "HYG"], ["GLD", "GLD"], ["USO", "USO"], ["UUP", "UUP"], ...VOL.map(s => [s, s]), ...FUTURES];
  const fundamentals = macroNames.map(([s, name]) => { const px = rowPx(s, bar, price); return px ? { ...px, name } : null; }).filter(Boolean);
  const named = NAMES.map(s => rowPx(s, bar, price)).filter(Boolean);
  const above50 = SECTORS.map(([s]) => math.cohortPhase(bar[s])).filter(p => p && p.last > p.e50).length;
  const breadth = { up: named.filter(r => r.d1 > 0).length, n: named.length, upPct: named.length ? named.filter(r => r.d1 > 0).length / named.length * 100 : null, sectorsAbove50: above50, sectors: SECTORS.length };
  const quants = SECTORS.map(([s, name]) => {
    const px = rowPx(s, bar, price);
    const phase = math.cohortPhase(bar[s]);
    const lived = math.phaseDays(bar[s]);
    const spy20 = math.retN(spy, 20);
    return px && phase ? { ...px, name, phase: phase.phase, e50: phase.e50, e200: phase.e200, rel20: px.d20 != null && spy20 != null ? px.d20 - spy20 : null, days: lived && lived.days, history: lived && lived.history } : null;
  }).filter(Boolean).sort((a, b) => (b.rel20 ?? -99) - (a.rel20 ?? -99));
  const hyg = bar.HYG, ief = bar.IEF;
  let credit = null;
  if (hyg && ief && hyg.length > 21 && ief.length > 21) {
    const map = new Map(ief.map(b => [b.d, b.c]));
    const ratio = hyg.filter(b => map.get(b.d) > 0).map(b => ({ d: b.d, v: b.c / map.get(b.d) }));
    const last = ratio.at(-1), prev = ratio.at(-2), back = ratio.at(-21);
    credit = { ratio: last && last.v, d1: last && prev && prev.v ? (last.v / prev.v - 1) * 100 : null, d20: last && back && back.v ? (last.v / back.v - 1) * 100 : null, asOf: last && last.d, source: "Yahoo HYG/IEF" };
  }
  const cpiLast = fredCpi && fredCpi.rows && fredCpi.rows.at(-1);
  const m2Last = fredM2 && fredM2.rows && fredM2.rows.at(-1);
  const dxy = math.retN(bar["DX-Y.NYB"], 20);
  const blocks = [
    { id: "growth", name: "Growth", value: math.retN(spy, 60), unit: "% SPY 60 sessions", note: "Equity proxy. Real GDP is a FRED series and is not substituted.", asOf: spy && spy.at(-1).d },
    { id: "inflation", name: "Inflation", value: yoy(fredCpi && fredCpi.rows), unit: "% CPI YoY", note: cpiLast ? "CPIAUCSL " + cpiLast.v.toFixed(1) + " · " + fredBrief(fredCpi) : fredBrief(fredCpi), asOf: fredCpi && fredCpi.asOf },
    { id: "fed", name: "Fed path", value: curve && curve.y2 != null && curve.y10 != null ? curve.y10 - curve.y2 : null, unit: "pp 10y − 2y", note: curve && curve.source, asOf: curve && curve.asOf },
    { id: "yields", name: "Yields", value: curve && curve.y10, unit: "% 10-year", note: curve && !curve.error ? "Latest Treasury print · " + curve.source : (curve && curve.error), asOf: curve && curve.asOf },
    { id: "credit", name: "Credit", value: fredHy && fredHy.rows ? fredHy.rows.at(-1).v : (credit && credit.d20), unit: fredHy && fredHy.rows ? "% HY OAS" : "% HYG/IEF 20 sessions", note: fredHy && fredHy.rows ? fredBrief(fredHy) : (fredHy && fredHy.error ? "FRED OAS did not answer (" + fredHy.error + "). HYG/IEF price ratio instead." : "HYG/IEF price ratio."), asOf: (fredHy && fredHy.asOf) || (credit && credit.asOf) },
    { id: "m2", name: "M2", value: m2Last ? m2Last.v : null, unit: "$bn M2SL", note: m2Last ? "YoY " + (yoy(fredM2.rows) == null ? "—" : yoy(fredM2.rows).toFixed(1) + "%") + " · " + fredBrief(fredM2) : fredBrief(fredM2), asOf: fredM2 && fredM2.asOf },
    { id: "dollar", name: "Dollar", value: dxy != null ? dxy : math.retN(bar.UUP, 20), unit: dxy != null ? "% DXY 20 sessions" : "% UUP 20 sessions", note: dxy != null ? "DX-Y.NYB from Yahoo (ICE US Dollar Index)." : "UUP, the dollar bull ETF. DXY did not answer.", asOf: (bar["DX-Y.NYB"] || bar.UUP || []).at?.(-1)?.d },
  ];
  const cohorts = quants.map(q => ({ symbol: q.symbol, name: q.name, phase: q.phase, last: q.last, d1: q.d1, d20: q.d20, rel20: q.rel20, rvol: q.rvol, e50: q.e50, e200: q.e200, days: q.days, history: q.history }));
  const vixPx = rowPx("^VIX", bar, price);
  const strategies = stampRules(strategyScan(cohorts, credit, fear, curve, vixPx));
  const plan = cohorts.map(c => ({ ...c, mode: c.phase === "IGNITION" || c.phase === "MATURE" ? "PAPER WATCH" : "STAND ASIDE", levels: math.paperGrid(c.last), size: paperSize(c.last) }));
  const fleet = plan.filter(c => c.mode === "PAPER WATCH").map(c => ({ ...c, status: "PAPER WATCH", pnl: c.d1 != null && c.last ? +(c.last * c.d1 / 100).toFixed(2) : null, note: "Paper roster. The share count is a sizing sketch. No order is created." }));
  const focus = fleet[0] || cohorts[0];
  const gridChoices = quants.map(q => q.symbol);
  const grid = focus ? { symbol: focus.symbol, last: focus.last, levels: math.paperGrid(focus.last), choices: gridChoices, note: "Paper levels at ±1%, ±2%, ±3% of the last trade. Nothing is sent." } : null;
  const pnl = quants.map(c => ({ symbol: c.symbol, name: c.name, last: c.last, day: c.d1, pnl: c.d1 != null && c.last ? +(c.last * c.d1 / 100).toFixed(2) : null, mark: "1 share × the session change. Not a booked position." }));
  const pnlTotal = { names: pnl.length, dayPnl: +pnl.reduce((s, r) => s + (r.pnl || 0), 0).toFixed(2), dayPct: pnl.filter(r => r.day != null).length ? pnl.filter(r => r.day != null).reduce((s, r) => s + r.day, 0) / pnl.filter(r => r.day != null).length : null };
  const stall = math.stallBook(Object.fromEntries(NAMES.filter(s => bar[s]).map(s => [s, bar[s]])), spy);
  const air = math.airpockets(chains, bar);
  const rvolRows = NAMES.map(s => {
    const px = rowPx(s, bar, price);
    const g = gexBy[s];
    return px ? { ...px, callVol: g ? g.callVol : null, putVol: g ? g.putVol : null, netVol: g ? g.netVol : null, posture: g ? g.posture : null } : null;
  }).filter(Boolean).sort((a, b) => (b.rvol ?? 0) - (a.rvol ?? 0));
  const weekly = ["SPY", "QQQ", ...SECTORS.map(s => s[0])].map(s => math.weeklyRead(s, bar[s], gexBy[s])).filter(Boolean);
  const reaction = SECTORS.map(([s, name]) => { const px = rowPx(s, bar, price); return px ? { symbol: s, name, d1: px.d1 } : null; }).filter(Boolean);
  const swing = swingPack(gex, prior, fear, credit, reaction, vixPx);
  const bots = gex.filter(g => g.putWall).slice(0, 16).map(g => ({
    symbol: g.symbol, spot: g.spot, put: g.putWall, call: g.callWall,
    gex: g.gexNotional, expiry: g.expiry ? new Date(g.expiry).toISOString().slice(0, 10) : null,
    premium: g.putPremium, risk: g.putPremium != null ? +(g.putPremium * 100).toFixed(2) : null,
    note: "Paper sketch of one short put at the put wall. Premium is the mid. Risk is that premium × 100. Not submitted.",
  }));
  const spyG = gexBy.SPY;
  const planner = spyG ? { symbol: "SPY", spot: spyG.spot, put: spyG.putWall, expiry: spyG.expiry ? new Date(spyG.expiry).toISOString().slice(0, 10) : null, payoff: math.structurePayoff(spyG.spot, spyG.putWall), note: "Payoff of a 1-share short put at the put wall versus holding the share, at expiry, intrinsic only. Not a trade." } : null;
  const ny = nyParts(Date.now());
  const priceDay = spy && spy.at(-1).d;
  const volDay = spy && (math.volumeBars(spy).at(-1) || spy.at(-1)).d;
  const sessionDate = priceDay || volDay;
  const sessionNote = sessionDate && sessionDate < ny.day ? "last completed session; today's bar is not in this history yet" : (ny.regular ? "session in progress" : "session close");
  return {
    updatedAt: new Date().toISOString(),
    session: { sessionDate, rvolAsOf: volDay, market: ny.regular ? "open" : ny.extended ? "extended" : "closed", tz: "America/New_York", day: ny.day, note: sessionNote },
    breadth,
    assumptions: math.ASSUMPTIONS,
    sources: {
      prices: "Nasdaq historical, Cboe index CSV, Yahoo chart v8, Stooq fallback",
      options: chains[0] ? chains[0].source : "Nasdaq / Yahoo options",
      fear: fear && fear.source, fearError: fear && fear.error || null,
      treasury: curve && curve.source, treasuryError: curve && curve.error || null,
      fred: [fredBrief(fredHy), fredBrief(fredCpi), fredBrief(fredM2)].join(" · "),
      missedCharts: src.chartErrors.map(e => e.symbol + ": " + e.error),
      missedOptions: src.optErrors.map(e => e.symbol + ": " + e.error),
    },
    fundamentals, quants, blocks, fear, curve, credit, cohorts, strategies, plan, fleet, grid, pnl, pnlTotal,
    stall, air, rvol: rvolRows, weekly, reaction, swing, bots, planner, gex,
  };
}

function strategyScan(cohorts, credit, fear, curve, vixPx) {
  const ign = cohorts.filter(c => c.phase === "IGNITION");
  const mature = cohorts.filter(c => c.phase === "MATURE");
  const brk = cohorts.filter(c => c.phase === "BREAK");
  const vix = vixPx && vixPx.last;
  const rules = [
    { name: "Ignition cohort", on: ign.length > 0, threshold: "above 50-day EMA, under 200-day EMA, 20-session return > 0", detail: ign.length ? ign.map(c => c.symbol).join(", ") + " above the 50-day and under the 200-day, up 20 sessions." : "No sector ETF is in IGNITION." },
    { name: "Mature trend", on: mature.length > 0, threshold: "above both EMAs and not down over 20 sessions", detail: mature.length ? mature.map(c => c.symbol).join(", ") + " above both moving averages." : "No sector ETF is MATURE." },
    { name: "Stand aside on break", on: brk.length > 0, threshold: "under both EMAs and 20-session return < 0", detail: brk.length ? brk.map(c => c.symbol).join(", ") + " under both averages and down 20 sessions." : "No sector ETF is in BREAK." },
    { name: "Credit not sliding", on: !!credit && credit.d20 != null && credit.d20 > -1, threshold: "HYG/IEF 20-session change > −1%", detail: credit && credit.d20 != null ? "HYG/IEF 20-session change " + credit.d20.toFixed(2) + "%." : "HYG/IEF unavailable." },
    { name: "Curve not deeply inverted", on: !!(curve && curve.y10 != null && curve.y2 != null && curve.y10 - curve.y2 > -0.5), threshold: "10y − 2y > −0.50 pp", detail: curve && curve.y10 != null && curve.y2 != null ? "10y − 2y = " + (curve.y10 - curve.y2).toFixed(2) + " pp." : (curve && curve.error) || "Treasury curve unavailable." },
    { name: "Fear washout", on: !!((fear && fear.score != null && fear.score <= 25) || (vix != null && vix >= 25)), threshold: "CNN Fear & Greed ≤ 25 or VIX ≥ 25", detail: "CNN " + (fear && fear.score != null ? fear.rating + " " + fear.score.toFixed(1) : (fear && fear.error) || "unavailable") + " · VIX " + (vix != null ? vix.toFixed(2) + " as of " + (vixPx.day || "") : "unavailable") + "." },
  ];
  return rules;
}
function stampRules(rules) {
  const prev = lastgood.get("strategy-state");
  const old = (prev && prev.value) || {};
  const next = {};
  const now = new Date().toISOString();
  for (const r of rules) {
    const was = old[r.name];
    r.lastChanged = was && was.on === !!r.on ? was.at : now;
    next[r.name] = { on: !!r.on, at: r.lastChanged };
  }
  lastgood.set("strategy-state", next);
  return rules;
}

function stageOf(norm) {
  if (norm == null) return null;
  if (norm >= 0.25) return "S1";
  if (norm >= 0.08) return "S2";
  if (norm >= 0.02) return "S3";
  if (norm > -0.02) return "S4";
  if (norm > -0.25) return "S5";
  return "S6";
}
function swingPack(gex, prior, fear, credit, reaction, vixPx) {
  const rows = gex.map(g => {
    const prev = prior && prior[g.symbol];
    const reclaimed = !!(prev && prev.spot < (g.flip || Infinity) && g.flip && g.spot >= g.flip);
    return { ...g, stage: stageOf(g.norm), aboveFlip: g.flip > 0 && g.spot >= g.flip && g.norm > 0, reclaimed, elevated: g.norm >= 0.30 };
  });
  const count = (pred) => rows.filter(pred).length;
  return {
    rows,
    danger: { mean: count(r => r.posture === "MEAN REVERT"), trend: count(r => r.posture === "TREND"), hold: count(r => r.posture === "NEUTRAL" || !r.posture), fresh: count(r => r.norm >= 0.15), exit: count(r => r.norm != null && Math.abs(r.norm) < 0.02) },
    campaigns: rows.filter(r => r.norm >= 0.15),
    flip: rows.filter(r => r.aboveFlip),
    stages: ["S1", "S2", "S3", "S4", "S5", "S6"].map(s => ({ stage: s, n: count(r => r.stage === s), names: rows.filter(r => r.stage === s).map(r => r.symbol) })),
    ignition: rows.filter(r => r.elevated),
    washout: { on: !!((fear && fear.score != null && fear.score <= 25) || (vixPx && vixPx.last >= 25)), fear, vix: vixPx ? vixPx.last : null, vixDay: vixPx && vixPx.day, note: "Washout is CNN Fear & Greed at or under 25, or VIX at or above 25. It is not a trade." },
    credit: { credit, reaction, fear },
  };
}

// Per-page row counts and feed errors, saved so missing data can be found from the database.
function health(d) {
  const n = v => Array.isArray(v) ? v.length : v ? 1 : 0;
  return {
    at: d.updatedAt, session: d.session,
    pages: { macro: n(d.fundamentals), quants: n(d.quants), blocks: (d.blocks || []).filter(b => b.value != null).length + "/" + n(d.blocks), cohorts: n(d.cohorts), strategies: n(d.strategies), plan: n(d.plan), fleet: n(d.fleet), grid: n(d.grid), pnl: n(d.pnl), rvol: n(d.rvol), weekly: n(d.weekly), stall: d.stall ? n(d.stall.rows || d.stall) : 0, airpocket: n(d.air), swing: d.swing ? n(d.swing.rows || d.swing) : 0, bots: n(d.bots), planner: n(d.planner), gex: n(d.gex) },
    blanks: (d.blocks || []).filter(b => b.value == null).map(b => b.id + ": " + (b.note || "no value")),
    sources: d.sources,
  };
}
function marketHours(now = Date.now()) { const p = nyParts(now); return !!(p.regular || p.extended); }

function snapshot(page, params) {
  if (!state.data) return { pending: true, error: state.error, page, message: state.error || "The first public-data pass is still running." };
  const d = state.data;
  const base = { page, updatedAt: d.updatedAt, session: d.session, breadth: d.breadth, assumptions: d.assumptions, sources: d.sources };
  let grid = d.grid;
  if (page === "grid" && params && params.get) {
    const sym = String(params.get("symbol") || "").toUpperCase();
    const row = (d.quants || []).find(r => r.symbol === sym);
    if (row) grid = { symbol: row.symbol, last: row.last, levels: math.paperGrid(row.last), choices: (d.grid && d.grid.choices) || [], note: d.grid && d.grid.note };
    else if (d.grid) grid = d.grid;
  }
  const map = {
    macro: { ...base, rows: d.fundamentals },
    quants: { ...base, rows: d.quants },
    blocks: { ...base, blocks: d.blocks, fear: d.fear, curve: d.curve, credit: d.credit },
    cohorts: { ...base, rows: d.cohorts },
    strategies: { ...base, rules: d.strategies },
    plan: { ...base, rows: d.plan },
    fleet: { ...base, rows: d.fleet },
    grid: { ...base, grid },
    config: { ...base, config: { rebalance: false, orders: false, rvolMin: 1.5, stallClosePos: 0.25, airGapPct: 2, sample: (d.rvol || []).slice(0, 8), note: "Rebalance is not implemented. This page cannot send an order. RVOL rows are the last completed session versus the prior 20." } },
    pnl: { ...base, rows: d.pnl, total: d.pnlTotal },
    rvol: { ...base, rows: d.rvol },
    weekly: { ...base, rows: d.weekly },
    stall: { ...base, stall: d.stall },
    airpocket: { ...base, rows: d.air },
    swing: { ...base, swing: d.swing },
    bots: { ...base, rows: d.bots },
    planner: { ...base, planner: d.planner },
  };
  return map[page] || { ...base, error: "Unknown page" };
}

function start(log) {
  const saved = lastgood.get("portal-snapshot");
  if (saved && saved.value && !state.data) { state.data = saved.value; state.at = 0; }
  if (!state.data) store.loadCache().then(c => { if (!state.data && c["portal-snapshot"] && c["portal-snapshot"].data) { state.data = c["portal-snapshot"].data; state.at = 0; if (log) log("keyless portal: restored last pass from postgres"); } }).catch(() => {});
  const tick = () => refresh().then(() => log && log("keyless portal refreshed")).catch(e => log && log("keyless portal: " + e.message));
  tick();
  // Every 60 seconds while US stocks trade (04:00–20:00 ET), every 10 minutes otherwise.
  let last = Date.now();
  setInterval(() => { const gap = marketHours() ? 15e3 : 10 * 60e3; if (Date.now() - last >= gap - 2e3) { last = Date.now(); tick(); } }, 15e3).unref();
  // GitHub Actions feed: if this host's own pass is missing or older, show the feed's last full pass.
  const pull = () => feed.pull().then(f => { if (useFeed(f) && log) log("keyless portal: used the GitHub feed pass"); }).catch(() => {});
  pull(); setInterval(pull, 90e3).unref();
}
function useFeed(f) {
  const p = f && f.portal, at = p && Date.parse(p.updatedAt);
  if (!p || !at) return false;
  const mine = state.data && Date.parse(state.data.updatedAt);
  if (state.data && mine && mine >= at) return false;
  state.data = p; state.at = 0;          // state.at 0 keeps the host's own refresh due
  return true;
}
async function refreshWithin(ms) {       // never hold a request longer than ms: the last pass (or the feed) is served meanwhile
  const job = refresh(); job.catch(() => {});
  if (!state.data) { try { useFeed(await feed.pull()); } catch {} }
  return Promise.race([job, new Promise(r => setTimeout(r, ms))]).catch(() => null);
}
module.exports = { CHARTS, start, refresh, refreshWithin, snapshot, useFeed, _assemble: assemble };
