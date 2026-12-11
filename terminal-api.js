// QuantSignal Terminal data API (/api/t/*). Every figure comes from a public feed read at request time:
//   quotes / sparklines / search / sector map  → Yahoo Finance batch endpoints (Nasdaq quote as fallback)
//   daily + intraday candles                   → Nasdaq historical / Yahoo chart (via keyless.js)
//   options flow                               → Nasdaq option chains (volume vs open interest, delayed), Unusual Whales when UW_API_KEY is set
// Nothing here is mocked. A feed that fails is reported in the response (`error` / `warnings`), never filled in.
"use strict";
const keyless = require("./keyless");
require("./site/indicators.js");                       // defines globalThis.Technicals (the app's own signal rules)
const { nyParts } = require("./oms/simbroker");

const J = keyless._fetchJson, num = keyless._num;
const send = (res, code, body, cache = "no-store") => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": cache }); res.end(JSON.stringify(body)); };
const sessionNow = () => { const p = nyParts(Date.now()); return { ...p, state: p.regular ? "REGULAR" : p.extended ? "EXTENDED" : "CLOSED" }; };
const live = () => sessionNow().extended;               // quotes refresh fast whenever any US session (04:00–20:00 ET) is open
const TTL = () => live() ? 8e3 : 60e3;

// ---------- Yahoo batch quotes ----------
const qcache = new Map(), scache = new Map();
let inflight = null;
async function yh(path) { const c = await keyless._yahooCrumb(); return J("https://query1.finance.yahoo.com" + path + (path.includes("?") ? "&" : "?") + "crumb=" + encodeURIComponent(c.crumb), 15000, { Cookie: c.cookie }, 2); }
function normQuote(r) {
  const reg = num(r.regularMarketPrice), prev = num(r.regularMarketPreviousClose);
  const st = r.marketState;
  const ext = st === "PRE" || st === "PREPRE" ? { px: num(r.preMarketPrice), pct: num(r.preMarketChangePercent), tag: "PRE", t: r.preMarketTime || null }
    : st === "POST" || st === "POSTPOST" || st === "CLOSED" ? { px: num(r.postMarketPrice), pct: num(r.postMarketChangePercent), tag: "POST", t: r.postMarketTime || null } : null;
  // Freshest print: in pre-/after-hours (and overnight, state CLOSED) use the extended-hours trade when it is newer than the regular-session print.
  const useExt = !!(ext && ext.px > 0 && ext.t && (!r.regularMarketTime || ext.t > r.regularMarketTime));
  const last = useExt ? ext.px : reg;
  const tSec = useExt ? ext.t : r.regularMarketTime;
  const crypto = r.quoteType === "CRYPTOCURRENCY";
  // Delay badge = measured age of the displayed print. Yahoo's exchangeDataDelayedBy flag says 15–20 for US stocks/ETFs
  // whose prints are seconds old, so it is only a fallback when the print has no timestamp.
  let dly = num(r.exchangeDataDelayedBy) || 0;
  if (tSec) { const age = (Date.now() / 1000 - tSec) / 60; dly = age < 3 ? 0 : Math.min(dly || 99, Math.round(age)); if (age >= 3 && !num(r.exchangeDataDelayedBy)) dly = Math.round(age); }
  if (!useExt && (r.quoteType === "EQUITY" || r.quoteType === "ETF") && st && st !== "REGULAR" && st !== "PRE" && st !== "POST") dly = 0;   // settled close with no later extended print
  return { s: r.symbol, name: r.shortName || r.longName || r.symbol, type: r.quoteType, last, prev, chg: last != null && prev ? last - prev : num(r.regularMarketChange),
    pct: last != null && prev ? (last / prev - 1) * 100 : num(r.regularMarketChangePercent), open: num(r.regularMarketOpen), high: num(r.regularMarketDayHigh), low: num(r.regularMarketDayLow),
    vol: num(r.regularMarketVolume), avgVol: num(r.averageDailyVolume3Month), mcap: num(r.marketCap), hi52: num(r.fiftyTwoWeekHigh), lo52: num(r.fiftyTwoWeekLow), epsF: num(r.epsForward), epsT: num(r.epsTrailingTwelveMonths),
    dly, state: st || null, ext: ext && ext.px ? { px: ext.px, pct: ext.pct, tag: ext.tag } : null, regClose: reg, session: useExt ? ext.tag : "REG", crypto,
    t: tSec ? new Date(tSec * 1000).toISOString() : null, src: "Yahoo" };
}
async function nasdaqQuote(sym) {
  const q = await keyless.nasdaqInfo(sym);
  const pct = q.change ? num(String(q.change).replace("%", "")) : null;
  return { s: sym, name: sym, last: q.last, prev: pct != null ? q.last / (1 + pct / 100) : null, chg: null, pct, state: null, t: null, src: "Nasdaq" };
}
async function quotes(symbols) {
  const want = [...new Set(symbols.map(s => String(s).trim().toUpperCase()).filter(s => /^[\^A-Z0-9.=\-]{1,12}$/.test(s)))].slice(0, 120);
  const ttlOf = s => /-USD$/.test(s) ? 4e3 : TTL();   // crypto trades 24/7 and updates every few seconds
  const stale = want.filter(s => { const c = qcache.get(s); return !c || Date.now() - c.at > ttlOf(s); });
  if (stale.length) {
    try {
      const j = await yh("/v7/finance/quote?symbols=" + encodeURIComponent(stale.join(",")));
      const now = Date.now();
      for (const r of (j.quoteResponse && j.quoteResponse.result) || []) { const q = normQuote(r); if (q.last != null) qcache.set(q.s, { q, at: now }); }
    } catch (e) { /* fall through to Nasdaq for the first few misses */ }
    const miss = stale.filter(s => { const c = qcache.get(s); return !c || Date.now() - c.at > ttlOf(s); }).slice(0, 12);
    await Promise.all(miss.map(s => nasdaqQuote(s).then(q => qcache.set(s, { q, at: Date.now() })).catch(() => {})));
  }
  return want.map(s => { const c = qcache.get(s); return c ? { ...c.q, ageMs: Date.now() - c.at } : { s, error: "no quote from Yahoo or Nasdaq" }; });
}
async function sparks(symbols) {
  const want = [...new Set(symbols)].slice(0, 60), ttl = live() ? 45e3 : 5 * 60e3;
  const stale = want.filter(s => { const c = scache.get(s); return !c || Date.now() - c.at > ttl; });
  for (let i = 0; i < stale.length; i += 20) {
    const batch = stale.slice(i, i + 20);
    try {
      const j = await yh("/v8/finance/spark?range=1d&interval=5m&symbols=" + encodeURIComponent(batch.join(",")));
      for (const s of batch) { const r = j[s]; if (r && (r.close || (r.indicators))) scache.set(s, { at: Date.now(), v: { t: r.timestamp, c: r.close, prev: r.chartPreviousClose ?? r.previousClose ?? null } }); }
    } catch (e) { /* sparkline is cosmetic; the quote still renders */ }
  }
  return Object.fromEntries(want.map(s => [s, scache.get(s) ? scache.get(s).v : null]));
}

keyless.setQuoteHook(sym => { const c = qcache.get(sym); if (!c || c.q.last == null || Date.now() - c.at > 25e3 || !c.q.t) return null;
  const day = nyParts(Date.parse(c.q.t)).day; return { symbol: sym, last: c.q.regClose ?? c.q.last, day, source: "Yahoo batch quote" }; });   // daily bars keep the regular-session price
// ---------- tape / watchlist / indices ----------
const TAPE = ["SPY", "QQQ", "IWM", "DIA", "^VIX", "^TNX", "DX-Y.NYB", "GC=F", "CL=F", "BTC-USD", "NVDA", "AAPL", "MSFT", "AMZN", "META", "GOOGL", "TSLA", "AVGO", "AMD", "NFLX", "JPM", "XOM", "LLY", "COIN"];
async function tape(url, res) {
  const syms = (url.searchParams.get("symbols") || TAPE.join(",")).split(",");
  const q = await quotes(syms);
  send(res, 200, { at: new Date().toISOString(), session: sessionNow(), source: "Yahoo Finance quotes (Nasdaq fallback)", quotes: q });
}
async function quotesRoute(url, res) {
  const syms = (url.searchParams.get("symbols") || "").split(",").filter(Boolean);
  if (!syms.length) return send(res, 400, { error: "pass ?symbols=SPY,NVDA" });
  const [q, sp] = await Promise.all([quotes(syms), url.searchParams.get("spark") === "0" ? {} : sparks(syms)]);
  send(res, 200, { at: new Date().toISOString(), session: sessionNow(), quotes: q.map(x => ({ ...x, spark: sp[x.s] || null })) });
}
async function search(url, res) {
  const q = (url.searchParams.get("q") || "").trim();
  if (!q) return send(res, 200, { results: [] });
  try {
    const j = await yh("/v1/finance/search?newsCount=0&quotesCount=8&q=" + encodeURIComponent(q));
    send(res, 200, { source: "Yahoo Finance search", results: (j.quotes || []).filter(x => x.symbol && ["EQUITY", "ETF", "INDEX", "FUTURE", "CRYPTOCURRENCY", "CURRENCY", "MUTUALFUND"].includes(x.quoteType)).map(x => ({ s: x.symbol, name: x.shortname || x.longname || "", type: x.quoteType, ex: x.exchDisp || "" })) });
  } catch (e) { send(res, 502, { results: [], error: "search: " + e.message }); }
}

// ---------- candles + levels ----------
const ema = (a, n) => { const k = 2 / (n + 1); let v = null; return a.map((x, i) => { if (i < n - 1) return null; v = v === null ? a.slice(0, n).reduce((s, y) => s + y, 0) / n : x * k + v * (1 - k); return v; }); };
const mean = a => a.reduce((s, x) => s + x, 0) / (a.length || 1);
function atrOf(b, n = 14) { const tr = b.slice(1).map((x, i) => Math.max(x.h - x.l, Math.abs(x.h - b[i].c), Math.abs(x.l - b[i].c))); if (tr.length < n) return null; let v = mean(tr.slice(0, n)); for (let i = n; i < tr.length; i++) v = (v * (n - 1) + tr[i]) / n; return v; }
function rsiOf(c, n = 14) { if (c.length <= n) return null; let g = 0, l = 0; for (let i = 1; i <= n; i++) { const d = c[i] - c[i - 1]; g += Math.max(d, 0) / n; l += Math.max(-d, 0) / n; } for (let i = n + 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; } return !l ? 100 : 100 - 100 / (1 + g / l); }

// Rules are fixed and shown on the page. Zones/levels/signals come only from the bars returned.
function analyse(bars) {
  const n = bars.length; if (n < 60) return { note: "Too few bars for levels (" + n + ")." };
  const closes = bars.map(b => b.c), e20 = ema(closes, 20), e50 = ema(closes, 50), e200 = ema(closes, 200);
  const A = atrOf(bars) || 0, last = bars[n - 1], px = last.c;
  // swing pivots (5-bar fractal)
  const piv = [];
  for (let i = 2; i < n - 2; i++) {
    const w = [bars[i - 2], bars[i - 1], bars[i + 1], bars[i + 2]];
    if (w.every(x => bars[i].l < x.l)) piv.push({ i, kind: "L", p: bars[i].l });
    if (w.every(x => bars[i].h > x.h)) piv.push({ i, kind: "H", p: bars[i].h });
  }
  // cluster pivots into support / resistance levels (within 0.6 ATR), keep touch counts
  const cluster = kind => {
    const pts = piv.filter(p => p.kind === kind).sort((a, b) => a.p - b.p), out = [];
    for (const p of pts) { const g = out[out.length - 1]; if (g && p.p - g.hi <= 0.6 * A) { g.hi = p.p; g.n++; g.last = Math.max(g.last, p.i); g.sum += p.p; } else out.push({ lo: p.p, hi: p.p, n: 1, last: p.i, sum: p.p }); }
    return out.map(g => ({ price: g.sum / g.n, lo: g.lo, hi: g.hi, touches: g.n, last: g.last }));
  };
  const sup = cluster("L"), res = cluster("H");
  const below = sup.filter(s => s.price < px).sort((a, b) => b.price - a.price), above = res.filter(r => r.price > px).sort((a, b) => a.price - b.price);
  // accumulation zones: ≥12-bar windows whose range ≤ 3.2 ATR(14) and whose up-volume share ≥ 54% with price holding above the 50-EMA slope floor
  const zones = [];
  for (let end = n - 1; end >= 30; end -= 1) {
    for (const len of [30, 20, 14]) {
      const s = end - len + 1; if (s < 0) continue;
      const w = bars.slice(s, end + 1), hi = Math.max(...w.map(b => b.h)), lo = Math.min(...w.map(b => b.l));
      if (hi - lo > 3.2 * A) continue;
      let up = 0, tot = 0; w.forEach((b, k) => { const prev = k ? w[k - 1].c : bars[Math.max(0, s - 1)].c; tot += b.v || 0; if (b.c >= prev) up += b.v || 0; });
      if (!tot || up / tot < 0.54) continue;
      if (zones.some(z => !(end < z.from || s > z.to))) break;
      zones.push({ from: s, to: end, lo, hi, upVol: up / tot, bars: len }); break;
    }
  }
  zones.sort((a, b) => b.to - a.to); zones.length = Math.min(zones.length, 4);
  // buy levels: three nearest supports below price + rising 50-EMA + 61.8% retrace of the last up-leg
  const buys = [];
  below.slice(0, 3).forEach((s, k) => buys.push({ price: s.price, label: "Support (" + s.touches + " touches)", kind: "support" }));
  if (e50[n - 1] && e50[n - 1] < px && e50[n - 1] > e50[n - 6]) buys.push({ price: e50[n - 1], label: "50-EMA (rising)", kind: "ema" });
  const lastHigh = [...piv].reverse().find(p => p.kind === "H"), lowBefore = lastHigh && [...piv].reverse().find(p => p.kind === "L" && p.i < lastHigh.i);
  if (lastHigh && lowBefore && lastHigh.p > lowBefore.p) { const r = lastHigh.p - 0.618 * (lastHigh.p - lowBefore.p); if (r < px) buys.push({ price: r, label: "61.8% retrace", kind: "fib" }); }
  const seen = []; const buyLevels = buys.sort((a, b) => b.price - a.price).filter(b => { if (seen.some(x => Math.abs(x - b.price) < 0.25 * A)) return false; seen.push(b.price); return true; }).slice(0, 4)
    .map((b, k) => ({ ...b, n: k + 1, distPct: (b.price / px - 1) * 100, stop: b.price - A }));
  // signals on bars (documented):  BRK = close > prior 20-bar high with volume ≥1.5× 20-bar avg;  PB = close back above 20-EMA after a low within 0.5 ATR of a support level while RSI(14)<50 turned up;  EXIT = close below 50-EMA after ≥3 closes above
  const sig = [], vol20 = i => mean(bars.slice(Math.max(0, i - 20), i).map(b => b.v || 0));
  for (let i = 25; i < n; i++) {
    const hh = Math.max(...bars.slice(i - 20, i).map(b => b.h));
    if (bars[i].c > hh && (bars[i].v || 0) >= 1.5 * vol20(i) && vol20(i) > 0) sig.push({ i, t: "BRK", side: "buy" });
    const nearSup = sup.some(s => s.last < i && Math.abs(bars[i - 1].l - s.price) <= 0.5 * A);
    const r1 = rsiOf(closes.slice(0, i)), r2 = rsiOf(closes.slice(0, i + 1));
    if (e20[i] && bars[i].c > e20[i] && bars[i - 1].c <= e20[i - 1] && nearSup && r1 < 50 && r2 > r1) sig.push({ i, t: "PB", side: "buy" });
    if (e50[i] && bars[i].c < e50[i] && [1, 2, 3].every(k => bars[i - k].c > e50[i - k])) sig.push({ i, t: "EXIT", side: "sell" });
  }
  const tech = (() => { try { const c = bars.filter(b => b.t && b.T).map(b => ({ ...b })); if (c.length < 220) return { direction: "n/a", reason: "needs 220 daily bars (" + c.length + ")" };
    const a = globalThis.Technicals.analyze(c, Date.now() + 864e5 * 400); return { direction: a.direction, score: a.score, max: a.maxScore, entry: a.entry, stop: a.stop, tp1: a.tp1, tp2: a.tp2, tp3: a.tp3, adx: a.adx, reason: a.reason }; } catch (e) { return { direction: "n/a", reason: e.message }; } })();
  return { atr: A, ema20: e20, ema50: e50, ema200: e200, rsi: rsiOf(closes), support: below.slice(0, 4), resistance: above.slice(0, 4), zones, buyLevels, signals: sig.slice(-14), system: tech,
    rules: { zones: "Accumulation zone = 14–30 bars with range ≤ 3.2×ATR(14) and ≥ 54% of volume on up-closes.", buy: "Buy level = nearest pivot supports (5-bar fractal clusters), rising 50-EMA, 61.8% retrace; stop = level − 1 ATR.", signals: "BRK: close > prior 20-bar high on ≥1.5× volume. PB: close back above 20-EMA after a low near support with RSI(14) < 50 turning up. EXIT: close below 50-EMA after 3 closes above.", system: "SYSTEM = QuantSignal signal engine (site/indicators.js): 8-factor LONG/SHORT/WAIT on completed daily candles." } };
}
const cacheMap = new Map();
async function chartRoute(url, res) {
  const symbol = (url.searchParams.get("symbol") || "SPY").toUpperCase().replace(/[^A-Z0-9.\^=\-]/g, ""), tf = url.searchParams.get("tf") || "1D";
  const key = symbol + "|" + tf, hit = cacheMap.get(key), ttl = tf === "1D" ? (live() ? 12e3 : 60e3) : (live() ? 12e3 : 90e3);
  if (hit && Date.now() - hit.at < ttl) return send(res, 200, hit.v);
  const warnings = [];
  let bars = [], source = "", tzNote = "";
  if (tf === "1D" || tf === "1W") {
    const c = await keyless.chart(symbol, "2y", "1d");
    bars = (c.bars || []).map(b => ({ d: b.d, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v || 0, t: Date.parse(b.d + "T14:30:00Z"), T: Date.parse(b.d + "T21:00:00Z") }));
    if (tf === "1W") { const wk = new Map(); for (const b of bars) { const d = new Date(b.t), k = new Date(d - ((d.getUTCDay() + 6) % 7) * 864e5).toISOString().slice(0, 10); const w = wk.get(k); if (w) { w.h = Math.max(w.h, b.h); w.l = Math.min(w.l, b.l); w.c = b.c; w.v += b.v; w.T = b.T; } else wk.set(k, { ...b, d: k }); } bars = [...wk.values()]; }
    source = c.source || "Nasdaq/Yahoo daily"; if (c.stale) warnings.push("daily history is last-good cache");
  } else {
    const range = tf === "5m" ? "5d" : tf === "15m" ? "1mo" : "3mo", interval = tf === "1H" ? "60m" : tf === "15m" ? "15m" : "5m";
    const c = await yh("/v8/finance/chart/" + encodeURIComponent(symbol) + "?range=" + range + "&interval=" + interval + "&includePrePost=true");
    const r = c.chart && c.chart.result && c.chart.result[0]; if (!r || !r.timestamp) throw new Error("no intraday bars for " + symbol);
    const q = r.indicators.quote[0]; bars = r.timestamp.map((t, i) => ({ d: new Date(t * 1000).toISOString(), t: t * 1000, T: t * 1000 + 3e5, o: num(q.open[i]), h: num(q.high[i]), l: num(q.low[i]), c: num(q.close[i]), v: num(q.volume[i]) || 0 })).filter(b => b.c > 0 && b.o > 0);
    source = "Yahoo chart " + interval;
  }
  if (!bars.length) throw new Error("no bars for " + symbol);
  const a = analyse(bars), q = (await quotes([symbol]))[0];
  const out = { symbol, tf, at: new Date().toISOString(), session: sessionNow(), source, quote: q, warnings, bars: bars.map(b => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v })), analysis: { ...a, ema20: a.ema20 && a.ema20.slice(-bars.length), ema50: a.ema50, ema200: a.ema200 } };
  cacheMap.set(key, { at: Date.now(), v: out }); send(res, 200, out);
}

// ---------- options flow (contract volume snapshot from the public chain) ----------
const FLOW_UNIVERSE = ["SPY", "QQQ", "IWM", "NVDA", "TSLA", "AAPL", "AMD", "MSFT", "META", "AMZN", "GOOGL", "AVGO", "NFLX", "COIN", "PLTR", "MU", "BA", "JPM", "XLF", "XLE", "GLD", "TLT", "HYG", "SMH", "MSTR", "UBER", "DELL", "CRWD", "LLY", "SOFI"];
const flowState = { at: 0, running: false, rows: [], tickers: [], errors: [], source: "Nasdaq option chain", uw: !!process.env.UW_API_KEY, uwNote: null };
async function flowOnce() {
  if (flowState.running) return; flowState.running = true;
  try {
    const rows = [], tickers = [], errors = [];
    let i = 0; const syms = FLOW_UNIVERSE.slice();
    const work = async () => { while (i < syms.length) { const s = syms[i++]; try {
      const o = await keyless.options(s); if (!(o && o.spot > 0)) continue;
      const exp = o.expiry, dte = exp ? Math.max(0, Math.round((exp - Date.now()) / 864e5)) : null; let cp = 0, pp = 0, cv = 0, pv = 0;
      for (const [side, list] of [["C", o.calls || []], ["P", o.puts || []]]) for (const k of list) {
        const mid = k.bid > 0 && k.ask > 0 ? (k.bid + k.ask) / 2 : k.last, vol = k.vol || 0; if (!(mid > 0) || !vol) continue;
        const prem = vol * mid * 100; if (side === "C") { cp += prem; cv += vol; } else { pp += prem; pv += vol; }
        const voi = k.oi > 0 ? vol / k.oi : null;
        if (prem >= 150e3 && vol >= 250 && (voi == null || voi >= 0.5)) {
          const aggr = k.last != null && k.ask > 0 && k.bid > 0 ? (k.last >= k.ask * 0.995 ? "ASK" : k.last <= k.bid * 1.005 ? "BID" : "MID") : "—";
          rows.push({ s, cp: side, strike: k.strike, exp, dte, last: k.last, bid: k.bid, ask: k.ask, vol, oi: k.oi, voi, prem, aggr, iv: k.iv || null, otmPct: side === "C" ? (k.strike / o.spot - 1) * 100 : (1 - k.strike / o.spot) * 100, spot: o.spot });
        }
      }
      tickers.push({ s, spot: o.spot, expiry: exp, dte, callPrem: cp, putPrem: pp, callVol: cv, putVol: pv, pcr: cv ? pv / cv : null, bias: cp + pp ? (cp - pp) / (cp + pp) : 0 });
    } catch (e) { errors.push(s + ": " + e.message); } } };
    await Promise.all([work(), work(), work(), work()]);
    if (process.env.UW_API_KEY) {
      try { const j = await J((process.env.UW_BASE || "https://api.unusualwhales.com") + "/api/option-trades/flow-alerts?limit=100", 15000, { Authorization: "Bearer " + process.env.UW_API_KEY, Accept: "application/json" });
        for (const a of (j.data || [])) rows.push({ s: a.ticker_symbol || a.ticker, cp: (a.type || "").toLowerCase().startsWith("c") ? "C" : "P", strike: num(a.strike), exp: a.expiry ? Date.parse(a.expiry) : null, dte: null, last: num(a.price), vol: num(a.volume || a.total_size), oi: num(a.open_interest), voi: num(a.volume_oi_ratio), prem: num(a.total_premium), aggr: (a.has_sweep ? "SWEEP" : "BLOCK"), iv: null, otmPct: null, spot: num(a.underlying_price), at: a.created_at, uw: true });
        flowState.uwNote = "Unusual Whales alerts merged"; } catch (e) { flowState.uwNote = "Unusual Whales: " + e.message; } }
    rows.sort((a, b) => b.prem - a.prem);
    Object.assign(flowState, { at: Date.now(), rows: rows.slice(0, 200), tickers: tickers.sort((a, b) => (b.callPrem + b.putPrem) - (a.callPrem + a.putPrem)), errors });
  } finally { flowState.running = false; }
}
async function flowRoute(url, res) {
  if (!flowState.at || Date.now() - flowState.at > (live() ? 30e3 : 5 * 60e3)) { const p = flowOnce(); if (!flowState.at) await p; }
  send(res, 200, { at: flowState.at ? new Date(flowState.at).toISOString() : null, session: sessionNow(), source: flowState.source + " (delayed; contract volume vs open interest — not individual tape prints)", uw: flowState.uw, uwNote: flowState.uwNote || (flowState.uw ? null : "Set UW_API_KEY for true sweep/block alerts"), rows: flowState.rows, tickers: flowState.tickers, errors: flowState.errors.slice(0, 6), universe: FLOW_UNIVERSE.length });
}

// ---------- sector heatmap ----------
const MAP = {
  Technology: ["XLK", ["AAPL", "MSFT", "NVDA", "AVGO", "ORCL", "AMD", "CRM", "ADBE"]], "Comm. Services": ["XLC", ["GOOGL", "META", "NFLX", "DIS", "TMUS", "VZ"]], "Cons. Discretionary": ["XLY", ["AMZN", "TSLA", "HD", "MCD", "NKE", "LOW"]],
  Financials: ["XLF", ["JPM", "V", "MA", "BAC", "WFC", "GS", "BRK-B"]], "Health Care": ["XLV", ["LLY", "UNH", "JNJ", "ABBV", "MRK", "TMO"]], Industrials: ["XLI", ["CAT", "GE", "RTX", "UNP", "HON", "BA"]],
  "Cons. Staples": ["XLP", ["WMT", "PG", "COST", "KO", "PEP", "PM"]], Energy: ["XLE", ["XOM", "CVX", "COP", "SLB", "EOG"]], Utilities: ["XLU", ["NEE", "SO", "DUK", "CEG"]], "Real Estate": ["XLRE", ["PLD", "AMT", "EQIX", "WELL"]], Materials: ["XLB", ["LIN", "SHW", "FCX", "NEM"]],
};
async function heat(url, res) {
  const all = Object.values(MAP).flatMap(([etf, n]) => [etf, ...n]), q = await quotes(all), by = Object.fromEntries(q.map(x => [x.s, x]));
  const sectors = Object.entries(MAP).map(([name, [etf, names]]) => ({ name, etf: by[etf], names: names.map(s => by[s]).filter(x => x && x.last != null) }));
  send(res, 200, { at: new Date().toISOString(), session: sessionNow(), source: "Yahoo Finance quotes · size = market cap", sectors });
}

// ---------- early-entry radar ----------
// Universe: the heat-map constituents plus extra liquid growth names. Daily bars are cached 15 min (keyless.js); live price comes from the Yahoo batch quote.
const EARLY_EXTRA = ["PLTR", "COIN", "MU", "SMCI", "CRWD", "UBER", "SOFI", "MSTR", "DELL", "SHOP", "PANW", "ANET", "ARM", "SNOW"];
const EARLY_UNIVERSE = [...new Set([...Object.values(MAP).flatMap(([, n]) => n), ...EARLY_EXTRA])];
const earlyState = { at: 0, running: false, rows: new Map(), scanned: 0, errors: [] };
function maxDrawdown(closes) { let peak = closes[0], dd = 0; for (const c of closes) { if (c > peak) peak = c; dd = Math.min(dd, c / peak - 1); } return dd * 100; }
async function earlyScanOne(sym) {
  const c = await keyless.chart(sym, "2y", "1d");
  const bars = (c.bars || []).filter(b => b.c > 0 && b.h > 0).map(b => ({ d: b.d, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v || 0, t: Date.parse(b.d + "T14:30:00Z"), T: Date.parse(b.d + "T21:00:00Z") }));
  if (bars.length < 120) throw new Error("only " + bars.length + " bars");
  const a = analyse(bars), n = bars.length, closes = bars.map(b => b.c);
  const e20 = a.ema20[n - 1], e50 = a.ema50[n - 1], e200 = a.ema200[n - 1];
  earlyState.rows.set(sym, { sym, at: Date.now(), n, a: { atr: a.atr, rsi: a.rsi, rsi3: rsiOf(closes.slice(0, -3)), e20, e50, e200, zones: a.zones, buy: a.buyLevels, res: a.resistance, sup: a.support, sys: a.system },
    hi20: Math.max(...bars.slice(-21, -1).map(b => b.h)), ret5: (closes[n - 1] / closes[n - 6] - 1) * 100, ret20: (closes[n - 1] / closes[n - 21] - 1) * 100, dd1y: maxDrawdown(closes.slice(-252)), lastBar: bars[n - 1].d, avgVol20: mean(bars.slice(-21, -1).map(b => b.v)) });
}
async function earlyScan() {
  if (earlyState.running) return; earlyState.running = true;
  try {
    const errs = []; let i = 0;
    const w = async () => { while (i < EARLY_UNIVERSE.length) { const s = EARLY_UNIVERSE[i++]; const have = earlyState.rows.get(s); if (have && Date.now() - have.at < 14 * 60e3) continue;
      try { await earlyScanOne(s); } catch (e) { errs.push(s + ": " + e.message); } } };
    await Promise.all([w(), w(), w(), w(), w(), w()]);
    earlyState.errors = errs; earlyState.at = Date.now();
  } finally { earlyState.running = false; }
}
function sessionFraction() { const p = nyParts(Date.now()); if (!p.trading) return 1; if (p.mins < 570) return 1; if (p.mins >= 960) return 1; return Math.max(0.04, (p.mins - 570) / 390); }
function buildEarly(qs) {
  const q = Object.fromEntries(qs.map(x => [x.s, x])), frac = sessionFraction(), picks = [];
  const flowBy = Object.fromEntries(flowState.tickers.map(t => [t.s, t]));
  for (const r of earlyState.rows.values()) {
    const quote = q[r.sym]; if (!quote || quote.last == null) continue;
    const px = quote.last, A = r.a.atr, trig = [];
    const zone = (r.a.zones || []).find(z => z.to >= r.n - 5 && px >= z.lo - 0.5 * A && px <= z.hi + 1.0 * A);
    if (zone) trig.push({ id: "ACC", name: "Accumulation zone", detail: zone.bars + "-bar base " + zone.lo.toFixed(2) + "–" + zone.hi.toFixed(2) + ", " + (zone.upVol * 100).toFixed(0) + "% of volume on up-closes", rule: "Range ≤ 3.2×ATR(14) over 14–30 bars, ≥54% up-close volume, price within the zone (−0.5 / +1 ATR)." });
    const buy = (r.a.buy || []).find(b => px - b.price >= -0.25 * A && px - b.price <= 0.75 * A);
    if (buy) trig.push({ id: "BUY", name: "Near buy level", detail: buy.label + " " + buy.price.toFixed(2) + " (" + ((px / buy.price - 1) * 100).toFixed(1) + "% above)", rule: "Price within 0.75 ATR above (or 0.25 ATR below) a computed buy level: pivot support cluster, rising 50-EMA, or 61.8% retrace." });
    const rvol = quote.vol && quote.avgVol ? quote.vol / (quote.avgVol * frac) : null;
    if (px > r.hi20 && rvol != null && rvol >= 1.3) trig.push({ id: "BRK", name: "Volume breakout", detail: "Above 20-day high " + r.hi20.toFixed(2) + " on " + rvol.toFixed(1) + "× pace volume", rule: "Price above the prior 20-day high with volume pace ≥ 1.3× its 3-month average (session-time adjusted)." });
    if (r.a.e20 && r.a.e50 && r.a.e20 > r.a.e50 && px > r.a.e20 && r.a.rsi >= 50 && r.a.rsi <= 70 && r.a.rsi > r.a.rsi3 && r.ret5 > 0) trig.push({ id: "MOM", name: "Momentum turn", detail: "RSI " + r.a.rsi.toFixed(0) + " rising, price > 20-EMA > 50-EMA, 5d " + r.ret5.toFixed(1) + "%" + (r.a.sys && r.a.sys.direction === "LONG" ? " · system LONG " + r.a.sys.score + "/" + r.a.sys.max : ""), rule: "20-EMA > 50-EMA, price > 20-EMA, RSI(14) 50–70 and higher than 3 bars ago, 5-day return > 0." });
    const f = flowBy[r.sym];
    if (f && f.callPrem + f.putPrem >= 1e6 && f.bias >= 0.4) trig.push({ id: "FLOW", name: "Bullish options flow", detail: "Call premium $" + (f.callPrem / 1e6).toFixed(1) + "M vs put $" + (f.putPrem / 1e6).toFixed(1) + "M, P/C vol " + (f.pcr == null ? "—" : f.pcr.toFixed(2)), rule: "Nearest-expiry chain: (call − put premium)/(total) ≥ 0.40 and total premium ≥ $1M (volume × mid × 100)." });
    if (!trig.length) continue;
    const sup = (r.a.buy || []).filter(b => b.price < px).sort((x, y) => y.price - x.price)[0] || (r.a.sup || []).filter(s => s.price < px)[0];
    const stopBasis = sup && px - sup.price <= 3 * A ? sup.price : null;
    const stop = stopBasis != null ? stopBasis - A : px - 2 * A;
    const riskPct = (px - stop) / px * 100, atrPct = A / px * 100, res = (r.a.res || []).filter(x => x.price > px)[0], target = res ? res.price : null;
    const rr = target ? (target - px) / (px - stop) : null;
    const score = Math.round(Math.min(100, 35 * Math.min(riskPct / 8, 1) + 25 * Math.min(atrPct / 5, 1) + 20 * Math.min(Math.abs(r.dd1y) / 50, 1) + (r.a.e200 && px < r.a.e200 ? 10 : 0) + (rr == null || rr < 1.5 ? 10 : 0)));
    picks.push({ s: r.sym, name: quote.name, px, pct: quote.pct, triggers: trig, conf: trig.length, stop, stopBasis: stopBasis != null ? "below support/buy level " + stopBasis.toFixed(2) + " − 1 ATR" : "no support within 3 ATR → price − 2 ATR", riskPct, atr: A, atrPct, target, targetBasis: res ? "next resistance (" + res.touches + " pivot touches)" : null, rr, maxDD1y: r.dd1y, riskScore: score, riskLabel: score < 35 ? "LOW" : score < 60 ? "MEDIUM" : "HIGH", rvol, ret5: r.ret5, ret20: r.ret20, sys: r.a.sys && r.a.sys.direction, barsAsOf: r.lastBar });
  }
  picks.sort((a, b) => b.conf - a.conf || a.riskScore - b.riskScore);
  return picks;
}
async function earlyRoute(url, res) {
  if (!earlyState.running && (!earlyState.at || Date.now() - earlyState.at > 5 * 60e3)) { const p = earlyScan(); if (earlyState.rows.size < 8) await Promise.race([p, new Promise(r => setTimeout(r, 12000))]); }
  if (!flowState.at && !flowState.running) flowOnce().catch(() => {});
  const qs = await quotes(EARLY_UNIVERSE), picks = buildEarly(qs);
  send(res, 200, { at: new Date().toISOString(), session: sessionNow(), scanned: earlyState.rows.size, universe: EARLY_UNIVERSE.length, scanning: earlyState.running, flowAt: flowState.at ? new Date(flowState.at).toISOString() : null, picks: picks.slice(0, 40), errors: earlyState.errors.slice(0, 5),
    method: "Each name is scanned on daily bars (Nasdaq/Yahoo) with live Yahoo quotes. A name is listed when at least one documented rule fires; more rules firing = higher confluence. Risk is computed from ATR(14), the nearest support and 1-year max drawdown — see the per-signal rule text. This is a screening aid, not advice." });
}


// ---------- headlines (public RSS, parsed here) ----------
const newsMod = require("./news-feeds");
let newsCache = { at: 0, v: null };
const unxml = t => String(t || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(+d)).replace(/&nbsp;/g, " ").trim();
async function news() {
  if (newsCache.v && Date.now() - newsCache.at < 90e3) return newsCache.v;
  try {
    const n = await newsMod.load(), items = [], bad = [];
    for (const f of n.feeds) {
      if (!f.ok) { bad.push(f.source); continue; }
      for (const m of f.xml.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/g)) {
        const b = m[0], title = unxml((/<title[^>]*>([\s\S]*?)<\/title>/.exec(b) || [])[1]), link = unxml((/<link[^>]*>([\s\S]*?)<\/link>/.exec(b) || [])[1]) || ((/<link[^>]*href="([^"]+)"/.exec(b) || [])[1]);
        const d = Date.parse(unxml((/<(?:pubDate|updated|published)[^>]*>([\s\S]*?)<\/(?:pubDate|updated|published)>/.exec(b) || [])[1]));
        if (title && Number.isFinite(d)) items.push({ title, link, t: d, src: f.source, cat: f.category });
      }
    }
    items.sort((a, b) => b.t - a.t);
    newsCache = { at: Date.now(), v: { items: items.slice(0, 40), failed: bad, at: new Date().toISOString() } };
  } catch (e) { if (!newsCache.v) newsCache = { at: Date.now(), v: { items: [], failed: ["all"], error: e.message, at: new Date().toISOString() } }; }
  return newsCache.v;
}
// ---------- one-call dashboard payload (keeps the 15 s refresh to ~2 requests per cycle) ----------
const WATCH = ["SPY", "QQQ", "IWM", "NVDA", "AAPL", "MSFT", "AMZN", "META", "GOOGL", "TSLA", "AVGO", "AMD", "NFLX", "JPM", "LLY", "XOM", "COIN", "PLTR", "MU", "SMH"];
const INDICES = [["SPY", "S&P 500 ETF"], ["QQQ", "Nasdaq-100 ETF"], ["IWM", "Russell 2000 ETF"], ["^VIX", "VIX"], ["^TNX", "US 10Y yield"], ["DX-Y.NYB", "Dollar index"], ["GC=F", "Gold"], ["CL=F", "WTI crude"], ["BTC-USD", "Bitcoin"]];
async function safe(label, fn, warnings) { try { return await fn(); } catch (e) { warnings.push(label + ": " + e.message); return null; } }
async function dash(url, res, ctx) {
  const warnings = [];
  const syms = [...new Set([...TAPE, ...WATCH, ...INDICES.map(i => i[0]), "^VIX3M", "^VVIX", "HYG", "TLT"])];
  const [q, sp, hm, nw, ctxData] = await Promise.all([
    safe("quotes", () => quotes(syms), warnings), safe("sparks", () => sparks([...WATCH, ...INDICES.map(i => i[0])]), warnings),
    safe("heat", async () => { const all = Object.values(MAP).flatMap(([etf, n]) => [etf, ...n]); const qq = await quotes(all), by = Object.fromEntries(qq.map(x => [x.s, x])); return Object.entries(MAP).map(([name, [etf, names]]) => ({ name, etf: by[etf], names: names.map(s => by[s]).filter(x => x && x.last != null) })); }, warnings),
    safe("news", news, warnings), safe("context", async () => (ctx ? await ctx() : {}), warnings)]);
  if (!flowState.at && !flowState.running) flowOnce().catch(() => {});
  const early = await safe("early", async () => { if (!earlyState.running && (!earlyState.at || Date.now() - earlyState.at > 5 * 60e3)) earlyScan().catch(() => {}); return buildEarly(await quotes(EARLY_UNIVERSE)).slice(0, 40); }, warnings);
  send(res, 200, { at: new Date().toISOString(), session: sessionNow(), warnings, watch: WATCH, indices: INDICES, quotes: q || [], sparks: sp || {}, heat: hm || [],
    flow: { at: flowState.at ? new Date(flowState.at).toISOString() : null, rows: flowState.rows.slice(0, 80), tickers: flowState.tickers, uw: flowState.uw, uwNote: flowState.uwNote || (flowState.uw ? null : "Set UW_API_KEY for true sweep/block alerts"), errors: flowState.errors.slice(0, 4) },
    early: { picks: early || [], scanned: earlyState.rows.size, universe: EARLY_UNIVERSE.length, scanning: earlyState.running, errors: earlyState.errors.slice(0, 4) }, news: nw, ctx: ctxData || {}, feeds: keyless.sources().feeds });
}

async function feeds(url, res) { send(res, 200, { at: new Date().toISOString(), session: sessionNow(), flow: { at: flowState.at, errors: flowState.errors.length }, feeds: keyless.sources().feeds }); }

async function handle(req, res, url, ctx) {
  try {
    const p = url.pathname;
    if (p === "/api/t/dash") return await dash(url, res, ctx);
    if (p === "/api/t/tape") return await tape(url, res);
    if (p === "/api/t/quotes") return await quotesRoute(url, res);
    if (p === "/api/t/search") return await search(url, res);
    if (p === "/api/t/chart") return await chartRoute(url, res);
    if (p === "/api/t/flow") return await flowRoute(url, res);
    if (p === "/api/t/heat") return await heat(url, res);
    if (p === "/api/t/early") return await earlyRoute(url, res);
    if (p === "/api/t/feeds") return await feeds(url, res);
    return send(res, 404, { error: "unknown /api/t route" });
  } catch (e) { return send(res, 502, { error: e.message }); }
}
async function prime() {
  if (!live()) return;
  let all = []; try { all = require("./portal-live").CHARTS || []; } catch {}
  const syms = [...new Set([...TAPE, ...all.filter(x => !x.startsWith("^") || true), ...EARLY_UNIVERSE, ...Object.values(MAP).flatMap(([e]) => [e])])];
  for (let i = 0; i < syms.length; i += 100) await quotes(syms.slice(i, i + 100)).catch(() => {});
}
function start(log) { setInterval(() => prime().catch(() => {}), 10e3).unref(); setTimeout(() => prime().catch(() => {}), 1500); setInterval(() => { if (live()) { flowOnce().catch(() => {}); earlyScan().catch(() => {}); } }, 60e3).unref(); setTimeout(() => earlyScan().catch(() => {}), 8000); setTimeout(() => flowOnce().then(() => log && log("flow ready: " + flowState.rows.length + " rows")).catch(() => {}), 4000); }
module.exports = { handle, start, quotes, analyse, _test: { analyse } };
