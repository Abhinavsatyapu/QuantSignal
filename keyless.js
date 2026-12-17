// Keyless market data for hosts where Yahoo rate-limits, Stooq hangs, and Cboe returns 403.
// Nasdaq (api.nasdaq.com) is the primary quote, daily-bar, and option-chain source.
// Yahoo is the fallback, with a crumb/cookie session, a browser User-Agent, and backoff on 429.
"use strict";
const math = require("./books-math");
const lastgood = require("./lastgood");

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
const ETFS = new Set("SPY QQQ IWM DIA TLT IEF HYG GLD USO UUP RSP XLB XLC XLE XLF XLI XLK XLP XLRE XLU XLV XLY".split(" "));
const cache = new Map();
const pause = new Map();
const down = new Map();       // host → { until, why }: hosts that time out from this server are skipped for 15 min
const feeds = {};
const MONTH = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

const num = v => {
  if (v == null) return null;
  const n = Number(String(v).replace(/[$,]/g, "").trim());
  return Number.isFinite(n) ? n : null;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
function note(name, ok, detail, ms, error) {
  feeds[name] = { name, ok: !!ok, detail: detail || "", ms: ms == null ? null : Math.round(ms), error: error ? String(error.message || error) : null, at: new Date().toISOString() };
}
// A quote may only open a new daily bar on a real session that has started (weekday, not an NYSE holiday, ≥ 9:30 ET).
// Nasdaq stamps weekend / pre-open quotes with the current date while the price is the last close.
const { nyParts } = require("./oms/simbroker");
function newSessionBar(qday) {
  if (!qday) return false;
  const n = nyParts(Date.now());
  return n.trading && qday === n.day && n.mins >= 570;
}
const nqSym = s => String(s).replace(/^\^/, "");
function assetClasses(symbol) {
  if (!symbol) return [];
  if (symbol.startsWith("^")) return ["index"];                 // ^VIX → Nasdaq index feed "VIX"
  return ETFS.has(symbol) ? ["etf", "stocks"] : ["stocks", "etf"];
}

async function cached(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit && hit.value && Date.now() - hit.at < ttl) return hit.value;
  if (hit && hit.inflight) return hit.inflight;
  const inflight = Promise.resolve().then(fn).then(value => {
    cache.set(key, { at: Date.now(), value });
    return value;
  }).catch(e => {
    cache.set(key, { at: hit && hit.value ? hit.at : 0, value: hit && hit.value });
    if (hit && hit.value) return hit.value;
    throw e;
  });
  cache.set(key, { at: hit && hit.at || 0, value: hit && hit.value, inflight });
  return inflight;
}

async function fetchText(url, ms = 20000, headers, tries = 3) {
  const host = new URL(url).host;
  if ((pause.get(host) || 0) > Date.now()) throw new Error("HTTP 429 backoff on " + host);
  const dn = down.get(host);
  if (dn && dn.until > Date.now()) throw new Error(host + " unreachable from this server (" + dn.why + "), retry after " + new Date(dn.until).toISOString().slice(11, 16) + " UTC");
  let wait = 600, last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json,text/csv,text/plain,*/*", ...headers }, redirect: "follow", signal: AbortSignal.timeout(ms) });
      const body = await r.text();
      if (r.status === 429 || r.status === 503) {
        pause.set(host, Date.now() + wait);
        last = new Error("HTTP " + r.status + " from " + host);
        await sleep(wait);
        wait = Math.min(wait * 2, 8000);
        continue;
      }
      if (!r.ok) throw new Error("HTTP " + r.status + " from " + host);
      if (body.trim().startsWith("<")) throw new Error("HTML from " + host);
      return body;
    } catch (e) {
      last = e;
      // A host that times out or refuses the connection (Nasdaq and FRED block many cloud IP ranges) would cost
      // ms × tries on every call and stall each page behind it. Skip it for 15 minutes and use the fallback source.
      if (e.name === "TimeoutError" || e.name === "AbortError" || /fetch failed|ECONNRE|ENOTFOUND|EAI_AGAIN|socket/i.test(e.message || "")) {
        down.set(host, { until: Date.now() + 15 * 60e3, why: e.name === "TimeoutError" || e.name === "AbortError" ? "timeout" : e.message.slice(0, 40) });
        break;
      }
      if (i === tries - 1) break;
      await sleep(wait);
      wait = Math.min(wait * 2, 8000);
    }
  }
  throw last;
}
const fetchJson = async (url, ms, headers, tries) => JSON.parse(await fetchText(url, ms, headers, tries));

let crumb = null, crumbAt = 0;
function cookieJarTake(jar, res) {
  const raw = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  const one = res.headers.get("set-cookie");
  const list = raw.length ? raw : (one ? [one] : []);
  for (const c of list) {
    const p = String(c).split(";")[0];
    const i = p.indexOf("=");
    if (i > 0) jar.set(p.slice(0, i).trim(), p.slice(i + 1).trim());
  }
}
function rememberCrumb(value) {
  crumb = value;
  crumbAt = Date.now();
  lastgood.set("yahoo-crumb", value);
  return crumb;
}
async function yahooCrumb() {
  if (crumb && crumb.crumb && Date.now() - crumbAt < 30 * 60e3) return crumb;
  const jar = new Map();
  const cookieHeader = () => [...jar.entries()].map(([k, v]) => k + "=" + v).join("; ");
  const hop = async (url) => {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "text/html,application/json,text/plain,*/*", ...(cookieHeader() ? { Cookie: cookieHeader() } : {}) },
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });
    cookieJarTake(jar, res);
    await res.arrayBuffer().catch(() => {});
    const loc = res.headers.get("location");
    return { status: res.status, loc: loc ? new URL(loc, url).href : null };
  };
  let last;
  try {
    let url = "https://fc.yahoo.com";
    for (let i = 0; i < 4 && url; i++) {
      const step = await hop(url);
      if (step.status < 300 || step.status >= 400 || !step.loc || step.loc === url) break;
      url = step.loc;
    }
    await hop("https://finance.yahoo.com/quote/SPY").catch(() => {});
    for (const host of ["query1", "query2"]) {
      try {
        const b = await fetch(`https://${host}.finance.yahoo.com/v1/test/getcrumb`, {
          headers: { "User-Agent": UA, Accept: "text/plain,*/*", ...(cookieHeader() ? { Cookie: cookieHeader() } : {}) },
          signal: AbortSignal.timeout(15000),
        });
        cookieJarTake(jar, b);
        const c = (await b.text()).trim();
        if (b.ok && c && !c.startsWith("<") && !c.startsWith("{") && c.length < 80) return rememberCrumb({ crumb: c, cookie: cookieHeader() });
        last = new Error("Yahoo crumb unavailable (" + (c.slice(0, 60) || b.status) + ")");
      } catch (e) { last = e; }
    }
  } catch (e) { last = e; }
  const prev = lastgood.get("yahoo-crumb");
  if (prev && prev.value && prev.value.crumb && Date.now() - Date.parse(prev.at) < 6 * 3600e3) {
    crumb = prev.value;
    crumbAt = Date.parse(prev.at) || Date.now();
    return crumb;
  }
  crumb = null;
  crumbAt = 0;
  throw last || new Error("Yahoo crumb unavailable");
}

function parseHistRows(rows) {
  const bars = [];
  for (const r of rows || []) {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(r.date || ""));
    const c = num(r.close);
    if (!m || !(c > 0)) continue;
    bars.push({ d: `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`, o: num(r.open) || c, h: num(r.high) || c, l: num(r.low) || c, c, v: num(r.volume) || 0 });
  }
  bars.sort((a, b) => a.d < b.d ? -1 : 1);
  return bars;
}
function parseExpiryLabel(label, now = new Date()) {
  const m = /([A-Za-z]+)\s+(\d{1,2})(?:,?\s*(\d{4}))?/.exec(String(label || ""));
  if (!m) return null;
  const month = MONTH[m[1].slice(0, 3).toLowerCase()];
  if (month == null) return null;
  let year = m[3] ? +m[3] : now.getUTCFullYear();
  let ms = Date.UTC(year, month, +m[2], 21);
  if (!m[3] && ms < now.getTime() - 36 * 3600e3) ms = Date.UTC(year + 1, month, +m[2], 21);
  return ms;
}
function midOf(bid, ask, last) {
  const b = num(bid), a = num(ask), l = num(last);
  if (b > 0 && a > 0 && a >= b && String(ask) !== "--") return (a + b) / 2;
  if (l > 0) return l;
  return null;
}

async function nasdaqHistory(symbol) {
  const classes = assetClasses(symbol);
  if (!classes.length) throw new Error("no Nasdaq history for " + symbol);
  const to = new Date();
  const from = new Date(to.getTime() - 760 * 864e5);
  const fmt = d => d.toISOString().slice(0, 10);
  let last;
  for (const asset of classes) {
    try {
      const j = await fetchJson(`https://api.nasdaq.com/api/quote/${encodeURIComponent(nqSym(symbol))}/historical?assetclass=${asset}&fromdate=${fmt(from)}&todate=${fmt(to)}&limit=9999`, 25000, { Accept: "application/json" });
      const bars = parseHistRows(j.data && j.data.tradesTable && j.data.tradesTable.rows);
      if (bars.length > 40) return bars;
      last = new Error(asset + " history short");
    } catch (e) { last = e; }
  }
  throw last || new Error("Nasdaq history empty");
}
const CBOE_INDEX = { "^VIX": "VIX", VIX: "VIX", "^VVIX": "VVIX", VVIX: "VVIX", "^VIX9D": "VIX9D", VIX9D: "VIX9D", "^VIX3M": "VIX3M", VIX3M: "VIX3M" };
function parseCboeCsv(body) {
  const lines = String(body || "").trim().split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return [];
  const head = lines[0].split(",").map(s => s.trim().toUpperCase());
  const col = name => head.indexOf(name);
  const bars = [];
  for (const line of lines.slice(1)) {
    const cells = line.split(",");
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(cells[col("DATE")] || "").trim());
    const close = num(cells[col("CLOSE")]);
    if (!m || !(close > 0)) continue;
    bars.push({
      d: `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`,
      o: num(cells[col("OPEN")]) || close,
      h: num(cells[col("HIGH")]) || close,
      l: num(cells[col("LOW")]) || close,
      c: close,
      v: 0,
    });
  }
  bars.sort((a, b) => a.d < b.d ? -1 : 1);
  return bars;
}
async function cboeIndex(symbol) {
  const id = CBOE_INDEX[symbol];
  if (!id) return null;
  const t0 = Date.now();
  const body = await fetchText("https://cdn.cboe.com/api/global/us_indices/daily_prices/" + id + "_History.csv", 25000);
  const bars = parseCboeCsv(body);
  if (bars.length < 20) throw new Error("Cboe " + id + " history short");
  note("cboe-index", true, id + " " + bars.at(-1).d + " " + bars.length, Date.now() - t0);
  const out = { symbol, price: bars.at(-1).c, bars, source: "Cboe " + id + "_History.csv", sessionDate: bars.at(-1).d };
  lastgood.set("cboe:" + id, out);
  return out;
}
async function stooqChart(symbol) {
  const mapped = { "^VIX": "^vix", "^VVIX": "^vvix", "DX-Y.NYB": "dx.f", "ES=F": "es.f", "NQ=F": "nq.f", "RTY=F": "rty.f", "YM=F": "ym.f" };
  const s = mapped[symbol] || (/^[A-Z.^][A-Z0-9.^]{0,8}$/.test(symbol) ? symbol.toLowerCase() + ".us" : null);
  if (!s) throw new Error("no Stooq symbol");
  const body = await fetchText("https://stooq.com/q/d/l/?s=" + encodeURIComponent(s) + "&i=d", 8000, null, 1);
  const lines = body.trim().split(/\r?\n/).filter(Boolean);
  const bars = [];
  for (const line of lines.slice(1)) {
    const [d, o, h, l, c, v] = line.split(",");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d || "") || !(num(c) > 0)) continue;
    bars.push({ d, o: num(o) || num(c), h: num(h) || num(c), l: num(l) || num(c), c: num(c), v: num(v) || 0 });
  }
  if (bars.length < 20) throw new Error("Stooq short");
  return { symbol, price: bars.at(-1).c, bars, source: "Stooq daily CSV", sessionDate: bars.at(-1).d };
}
async function yahooChart(symbol, range, interval) {
  let c = null;
  try { c = await yahooCrumb(); } catch { c = null; }
  let last = c ? null : new Error("Yahoo crumb unavailable");
  for (const host of ["query1", "query2"]) {
    try {
      const crumbQ = c ? "&crumb=" + encodeURIComponent(c.crumb) : "";
      const headers = c ? { Cookie: c.cookie } : {};
      const j = await fetchJson(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}&includePrePost=false${crumbQ}`, 20000, headers);
      const r = j.chart && j.chart.result && j.chart.result[0];
      if (!r || !r.timestamp) throw new Error("empty");
      const q = r.indicators.quote[0] || {};
      const bars = r.timestamp.map((t, i) => ({
        d: new Date(t * 1000).toISOString().slice(0, 10),
        o: num(q.open && q.open[i]), h: num(q.high && q.high[i]), l: num(q.low && q.low[i]), c: num(q.close && q.close[i]), v: num(q.volume && q.volume[i]) || 0,
      })).filter(b => b.c > 0).reduce((out, b) => { if (out.length && out.at(-1).d === b.d) out[out.length - 1] = b; else out.push(b); return out; }, []);
      const price = num(r.meta && r.meta.regularMarketPrice) || (bars.at(-1) && bars.at(-1).c);
      return { symbol, price, bars, source: "Yahoo chart v8" };
    } catch (e) { last = e; }
  }
  throw last || new Error("Yahoo chart failed");
}

// Daily history is cached 15 min; the last price is overlaid from a live quote (cached 45 s) on every call.
let quoteHook = null;                       // terminal-api registers its Yahoo batch cache here: one request prices the whole universe
function setQuoteHook(fn) { quoteHook = fn; }
async function chart(symbol, range = "2y", interval = "1d") {
  const base = await chartBase(symbol, range, interval);
  if (interval !== "1d" || !base || !Array.isArray(base.bars) || !base.bars.length) return base;
  try {
    let q = null;
    try { q = quoteHook && quoteHook(symbol); } catch { q = null; }
    if (!q) q = await nasdaqInfo(symbol);
    if (!(q.last > 0)) return base;
    const bars = base.bars.slice(), lb = bars.at(-1);
    if (q.day && q.day > lb.d) { if (newSessionBar(q.day)) bars.push({ d: q.day, o: q.last, h: q.last, l: q.last, c: q.last, v: null, partial: true }); }
    else if (!q.day || q.day === lb.d) bars[bars.length - 1] = { ...lb, c: q.last, h: Math.max(lb.h ?? q.last, q.last), l: Math.min(lb.l ?? q.last, q.last) };
    return { ...base, price: q.last, bars, quoteAt: new Date().toISOString() };
  } catch { return base; }
}
async function chartBase(symbol, range, interval) {
  return cached("chart:" + symbol + ":" + range + ":" + interval, 15 * 60e3, async () => {
    const t0 = Date.now();
    if (CBOE_INDEX[symbol]) {
      try { return await cboeIndex(symbol); }
      catch (e) {
        note("cboe-index", false, symbol, Date.now() - t0, e);
        const prev = lastgood.get("cboe:" + CBOE_INDEX[symbol]);
        if (prev && prev.value && prev.value.bars) return { ...prev.value, stale: true, asOf: prev.at };
      }
    }
    try {
      const bars = await nasdaqHistory(symbol);
      let price = bars.at(-1).c;
      try {
        const q = await nasdaqInfo(symbol);
        if (q.last > 0) price = q.last;
        if (q.day && q.day > bars.at(-1).d && q.last > 0 && newSessionBar(q.day)) bars.push({ d: q.day, o: q.last, h: q.last, l: q.last, c: q.last, v: null, partial: true });
      } catch { /* history alone is enough */ }
      note("nasdaq-chart", true, symbol + " " + bars.length + " bars", Date.now() - t0);
      return { symbol, price, bars, source: "Nasdaq historical", sessionDate: bars.filter(b => b.v > 0).at(-1)?.d || bars.at(-1).d };
    } catch (e) {
      note("nasdaq-chart", false, symbol, Date.now() - t0, e);
      const t1 = Date.now();
      try {
        const y = await yahooChart(symbol, range, interval);
        note("yahoo-chart", true, symbol, Date.now() - t1);
        y.sessionDate = (y.bars || []).filter(b => b.v > 0).at(-1)?.d || (y.bars.at(-1) && y.bars.at(-1).d);
        return y;
      } catch (e2) {
        note("yahoo-chart", false, symbol, Date.now() - t1, e2);
        try {
          const s = await stooqChart(symbol);
          note("stooq-chart", true, symbol, Date.now() - t1);
          return s;
        } catch (e3) {
          note("stooq-chart", false, symbol, Date.now() - t1, e3);
          throw new Error(symbol + " chart: Nasdaq " + e.message + "; Yahoo " + e2.message + "; Stooq " + e3.message);
        }
      }
    }
  });
}

function withIv(row, spot, expiry, cp) {
  const T = expiry ? Math.max((expiry - Date.now()) / (365 * 864e5), 1 / 365) : null;
  const mid = midOf(row.bid, row.ask, row.last);
  const iv = row.iv > 0 ? row.iv : (mid && T ? math.impliedVol(mid, spot, row.strike, T, cp) : null);
  return { ...row, iv };
}
async function nasdaqOptions(symbol) {
  const classes = assetClasses(symbol);
  let last;
  for (const asset of classes) {
    try {
      const j = await fetchJson(`https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/option-chain?assetclass=${asset}&limit=200&offset=0&money=at`, 25000, { Accept: "application/json" });
      const data = j.data;
      const spotMatch = /\$([0-9][0-9,.]*)/.exec(String(data && data.lastTrade || ""));
      const spot = spotMatch ? num(spotMatch[1]) : null;
      const raw = ((data && data.table && data.table.rows) || []).filter(r => num(r.strike) > 0);
      if (!(spot > 0) || raw.length < 4) { last = new Error(asset + " chain thin"); continue; }
      const byExp = new Map();
      for (const r of raw) {
        const exp = parseExpiryLabel(r.expiryDate || r.expirygroup);
        if (!exp) continue;
        const call = { strike: num(r.strike), oi: num(r.c_Openinterest) || 0, vol: num(r.c_Volume) || 0, bid: num(r.c_Bid), ask: num(r.c_Ask), last: num(r.c_Last) };
        const put = { strike: num(r.strike), oi: num(r.p_Openinterest) || 0, vol: num(r.p_Volume) || 0, bid: num(r.p_Bid), ask: num(r.p_Ask), last: num(r.p_Last) };
        const bag = byExp.get(exp) || { calls: [], puts: [] };
        if (call.oi || call.vol) bag.calls.push(withIv(call, spot, exp, "C"));
        if (put.oi || put.vol) bag.puts.push(withIv(put, spot, exp, "P"));
        byExp.set(exp, bag);
      }
      const expiry = [...byExp.keys()].filter(ms => ms >= Date.now() - 36 * 3600e3).sort((a, b) => a - b)[0];
      const bag = expiry && byExp.get(expiry);
      if (!bag || bag.calls.length + bag.puts.length < 4) { last = new Error(asset + " no expiry"); continue; }
      return { symbol, spot, expiry, calls: bag.calls, puts: bag.puts, source: "Nasdaq option chain" };
    } catch (e) { last = e; }
  }
  throw last || new Error("Nasdaq options empty");
}
// Full book: every strike and every expiry for the next 45 days (Nasdaq, one request per asset class).
// Used for dealer-gamma maps, walls and the flip, which need the whole book, not one expiry.
async function optionsBook(symbol, days = 45) {
  return cached("book:" + symbol, 50e3, async () => {
    const t0 = Date.now(), from = new Date(Date.now() - 864e5).toISOString().slice(0, 10), to = new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
    let last;
    for (const asset of assetClasses(symbol)) {
      try {
        const j = await fetchJson(`https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/option-chain?assetclass=${asset}&limit=3000&offset=0&fromdate=${from}&todate=${to}&excode=oprac&callput=callput&money=all&type=all`, 30000, { Accept: "application/json" });
        const data = j.data;
        const spotMatch = /\$([0-9][0-9,.]*)/.exec(String(data && data.lastTrade || ""));
        const spot = spotMatch ? num(spotMatch[1]) : null;
        const raw = ((data && data.table && data.table.rows) || []);
        if (!(spot > 0)) { last = new Error(asset + " no spot"); continue; }
        let group = null; const legs = [];
        for (const r of raw) {
          if (r.expirygroup) group = r.expirygroup;            // header rows carry the full date with the year
          const K = num(r.strike); if (!(K > 0)) continue;
          if (Math.abs(K / spot - 1) > 0.25) continue;
          const exp = parseExpiryLabel(group || r.expiryDate) || parseExpiryLabel(r.expiryDate);
          if (!exp || exp < Date.now() - 36 * 3600e3) continue;
          const c = withIv({ strike: K, oi: num(r.c_Openinterest) || 0, vol: num(r.c_Volume) || 0, bid: num(r.c_Bid), ask: num(r.c_Ask), last: num(r.c_Last) }, spot, exp, "C");
          const p = withIv({ strike: K, oi: num(r.p_Openinterest) || 0, vol: num(r.p_Volume) || 0, bid: num(r.p_Bid), ask: num(r.p_Ask), last: num(r.p_Last) }, spot, exp, "P");
          if (c.oi || c.vol) legs.push({ cp: "C", exp, ...c });
          if (p.oi || p.vol) legs.push({ cp: "P", exp, ...p });
        }
        const exps = new Set(legs.map(l => l.exp));
        if (legs.filter(l => l.oi > 0).length < 8) { last = new Error(asset + " book thin"); continue; }
        note("nasdaq-book", true, symbol + " " + legs.length + " contracts, " + exps.size + " expiries", Date.now() - t0);
        return { symbol, spot, legs, expiries: exps.size, source: "Nasdaq full book (" + exps.size + " expiries ≤ " + days + " d)" };
      } catch (e) { last = e; }
    }
    note("nasdaq-book", false, symbol, Date.now() - t0, last);
    const t1 = Date.now();
    try { const y = await yahooBook(symbol, days); note("yahoo-book", true, symbol + " " + y.legs.length + " contracts, " + y.expiries + " expiries", Date.now() - t1); return y; }
    catch (e2) { note("yahoo-book", false, symbol, Date.now() - t1, e2); throw new Error(symbol + " book: Nasdaq " + (last && last.message) + "; Yahoo " + e2.message); }
  });
}
// Full book from Yahoo: one request per expiry within `days` (max 10 expiries). Fallback when Nasdaq is unreachable.
async function yahooBook(symbol, days = 45) {
  const c = await yahooCrumb();
  const base = "https://query1.finance.yahoo.com/v7/finance/options/" + encodeURIComponent(symbol) + "?crumb=" + encodeURIComponent(c.crumb);
  const j0 = await fetchJson(base, 20000, { Cookie: c.cookie }, 2);
  const r0 = j0.optionChain && j0.optionChain.result && j0.optionChain.result[0];
  if (!r0) throw new Error("Yahoo options empty for " + symbol);
  const q = r0.quote || {}, spot = num(q.regularMarketPrice) || num(q.postMarketPrice) || num(q.preMarketPrice);
  if (!(spot > 0)) throw new Error("Yahoo options has no spot for " + symbol);
  const lim = Date.now() + days * 864e5;
  const dates = (r0.expirationDates || []).filter(d => d * 1000 <= lim).slice(0, 8);
  const blocks = await Promise.all(dates.map(d => d === (r0.options && r0.options[0] && r0.options[0].expirationDate) ? Promise.resolve(r0.options[0])
    : fetchJson(base + "&date=" + d, 20000, { Cookie: c.cookie }, 2).then(j => j.optionChain.result[0].options[0]).catch(() => null)));
  const legs = [];
  for (const b of blocks) {
    if (!b || !b.expirationDate) continue;
    const dt = new Date(b.expirationDate * 1000), exp = Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate(), 21);
    if (exp < Date.now() - 36 * 3600e3) continue;
    for (const [cp, list] of [["C", b.calls || []], ["P", b.puts || []]]) for (const row of list) {
      const K = num(row.strike); if (!(K > 0) || Math.abs(K / spot - 1) > 0.25) continue;
      const leg = withIv({ strike: K, oi: num(row.openInterest) || 0, vol: num(row.volume) || 0, bid: num(row.bid), ask: num(row.ask), last: num(row.lastPrice), iv: num(row.impliedVolatility) > 0.03 ? num(row.impliedVolatility) : null }, spot, exp, cp);
      if (leg.oi || leg.vol) legs.push({ cp, exp, ...leg });
    }
  }
  const exps = new Set(legs.map(l => l.exp));
  if (legs.filter(l => l.oi > 0).length < 8) throw new Error("Yahoo book thin for " + symbol);
  return { symbol, spot, legs, expiries: exps.size, source: "Yahoo options (" + exps.size + " expiries ≤ " + days + " d)" };
}
async function yahooOptions(symbol) {
  const c = await yahooCrumb();
  const j = await fetchJson("https://query1.finance.yahoo.com/v7/finance/options/" + encodeURIComponent(symbol) + "?crumb=" + encodeURIComponent(c.crumb), 25000, { Cookie: c.cookie });
  const r = j.optionChain && j.optionChain.result && j.optionChain.result[0];
  const block = r && r.options && r.options[0];
  if (!r || !block) throw new Error("Yahoo options empty for " + symbol);
  const spot = num(r.quote && (r.quote.regularMarketPrice || r.quote.preMarketPrice));
  if (!(spot > 0)) throw new Error("Yahoo options has no spot for " + symbol);
  const map = row => ({ strike: num(row.strike), oi: num(row.openInterest) || 0, vol: num(row.volume) || 0, bid: num(row.bid), ask: num(row.ask), last: num(row.lastPrice), iv: num(row.impliedVolatility) });
  return { symbol, spot, expiry: block.expirationDate ? block.expirationDate * 1000 : null, calls: (block.calls || []).map(map).filter(x => x.strike > 0), puts: (block.puts || []).map(map).filter(x => x.strike > 0), source: "Yahoo options v7" };
}
async function options(symbol) {
  return cached("opt:" + symbol, 3 * 60e3, async () => {
    const t0 = Date.now();
    try {
      const o = await nasdaqOptions(symbol);
      note("nasdaq-options", true, symbol + " " + (o.calls.length + o.puts.length) + " contracts", Date.now() - t0);
      return o;
    } catch (e) {
      note("nasdaq-options", false, symbol, Date.now() - t0, e);
      const t1 = Date.now();
      try {
        const y = await yahooOptions(symbol);
        note("yahoo-options", true, symbol, Date.now() - t1);
        return y;
      } catch (e2) {
        note("yahoo-options", false, symbol, Date.now() - t1, e2);
        throw new Error(symbol + " options: Nasdaq " + e.message + "; Yahoo " + e2.message);
      }
    }
  });
}

async function nasdaqInfo(symbol) {
  return cached("nq:" + symbol, nyParts(Date.now()).extended ? 10e3 : 120e3, async () => {
    const t0 = Date.now();
    const classes = assetClasses(symbol);
    let last;
    for (const asset of classes.length ? classes : ["stocks"]) {
      try {
        const j = await fetchJson(`https://api.nasdaq.com/api/quote/${encodeURIComponent(nqSym(symbol))}/info?assetclass=${asset}`, 15000, { Accept: "application/json" });
        const p = j.data && j.data.primaryData;
        const lastSale = num(p && p.lastSalePrice);
        if (!(lastSale > 0)) throw new Error("empty");
        note("nasdaq-quote", true, symbol + " " + lastSale, Date.now() - t0);
        const stamp = /([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/.exec(p.lastTradeTimestamp || "");
        const mon = stamp && MONTH[stamp[1].slice(0, 3).toLowerCase()];
        const day = stamp && mon != null ? `${stamp[3]}-${String(mon + 1).padStart(2, "0")}-${String(+stamp[2]).padStart(2, "0")}` : null;
        const bid = num(p.bidPrice), ask = num(p.askPrice), sec = j.data && j.data.secondaryData;
        return { symbol, last: lastSale, day, change: p.percentageChange || null, bid: bid > 0 ? bid : null, ask: ask > 0 ? ask : null,
                 realTime: !!p.isRealTime, at: p.lastTradeTimestamp || null, extLast: num(sec && sec.lastSalePrice) || null, source: "Nasdaq quote" };
      } catch (e) { last = e; }
    }
    note("nasdaq-quote", false, symbol, Date.now() - t0, last);
    try {   // Yahoo fallback: last price and session date from the chart endpoint
      const y = await yahooChart(symbol, "5d", "1d"), b = y.bars.at(-1);
      note("yahoo-quote", true, symbol + " " + y.price, Date.now() - t0);
      return { symbol, last: y.price, day: b && b.d, change: null, bid: null, ask: null, realTime: false, at: null, extLast: null, source: "Yahoo chart" };
    } catch (e2) { note("yahoo-quote", false, symbol, Date.now() - t0, e2); }
    throw last || new Error("Nasdaq quote empty");
  });
}

async function fearGreed() {
  return cached("cnn", 15 * 60e3, async () => {
    const t0 = Date.now();
    try {
      const j = await fetchJson("https://production.dataviz.cnn.io/index/fearandgreed/graphdata", 15000, { Accept: "application/json", Referer: "https://www.cnn.com/markets/fear-and-greed" });
      const f = j.fear_and_greed;
      if (!f || !Number.isFinite(num(f.score))) throw new Error("CNN Fear & Greed payload missing a score");
      note("cnn", true, f.rating + " " + num(f.score).toFixed(1), Date.now() - t0);
      return { score: num(f.score), rating: f.rating, prevClose: num(f.previous_close), week: num(f.previous_1_week), month: num(f.previous_1_month), asOf: f.timestamp, source: "CNN Fear & Greed" };
    } catch (e) { note("cnn", false, "", Date.now() - t0, e); throw e; }
  });
}
async function treasury() {
  return cached("ust", 6 * 3600e3, async () => {
    const t0 = Date.now();
    try {
      const ym = d => d.toISOString().slice(0, 7).replace("-", ""), url = d => `https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/all/${ym(d)}?type=daily_treasury_yield_curve&field_tdr_date_value_month=${ym(d)}&page&_format=csv`;
      let body = await fetchText(url(new Date()));                          // current month; early in a month it can be empty
      if (body.trim().split(/\r?\n/).filter(Boolean).length < 2) body = await fetchText(url(new Date(Date.now() - 20 * 864e5)));
      const lines = body.trim().split(/\r?\n/).filter(Boolean);
      const head = lines[0].split(",").map(s => s.replace(/^"|"$/g, ""));
      const last = lines[1].split(",").map(s => s.replace(/^"|"$/g, ""));
      const row = Object.fromEntries(head.map((h, i) => [h, last[i]]));
      note("treasury", true, row.Date, Date.now() - t0);
      return { asOf: row.Date, m3: num(row["3 Mo"]), y2: num(row["2 Yr"]), y10: num(row["10 Yr"]), y30: num(row["30 Yr"]), source: "Treasury.gov daily yield curve CSV" };
    } catch (e) { note("treasury", false, "", Date.now() - t0, e); throw e; }
  });
}
// FRED: official API when FRED_API_KEY is set (free key), otherwise the public CSV, shortened to ~4 years.
// CPI falls back to the BLS public API. The last good series is kept in Postgres so a restart never blanks it.
const BLS = { CPIAUCSL: "CUSR0000SA0" };
async function fredApi(id) {
  const key = process.env.FRED_API_KEY; if (!key) throw new Error("no FRED_API_KEY");
  const start = new Date(Date.now() - 4 * 365 * 864e5).toISOString().slice(0, 10);
  const j = JSON.parse(await fetchText("https://api.stlouisfed.org/fred/series/observations?series_id=" + encodeURIComponent(id) + "&api_key=" + encodeURIComponent(key) + "&file_type=json&observation_start=" + start, 20000, null, 2));
  return (j.observations || []).filter(o => o.value !== ".").map(o => ({ d: o.date, v: Number(o.value) })).filter(x => Number.isFinite(x.v));
}
async function fredCsv(id) {
  const start = new Date(Date.now() - 4 * 365 * 864e5).toISOString().slice(0, 10);
  const body = await fetchText("https://fred.stlouisfed.org/graph/fredgraph.csv?id=" + encodeURIComponent(id) + "&cosd=" + start, 20000, null, 2);
  return body.trim().split(/\r?\n/).slice(1).map(l => l.split(",")).filter(x => x[1] && x[1] !== ".").map(x => ({ d: x[0], v: Number(x[1]) })).filter(x => Number.isFinite(x.v));
}
async function blsSeries(sid) {
  const y = new Date().getUTCFullYear();
  const j = JSON.parse(await fetchText("https://api.bls.gov/publicAPI/v1/timeseries/data/" + sid + "?startyear=" + (y - 3) + "&endyear=" + y, 20000, null, 2));
  const data = (((j.Results || {}).series || [])[0] || {}).data || [];
  return data.filter(r => /^M(0[1-9]|1[0-2])$/.test(r.period)).map(r => ({ d: r.year + "-" + r.period.slice(1) + "-01", v: Number(r.value) })).filter(x => Number.isFinite(x.v)).sort((a, b) => a.d.localeCompare(b.d));
}
async function fred(id) {
  const t0 = Date.now();
  let store = null; try { store = require("./store"); } catch {}
  try {
    return await cached("fred:" + id, 6 * 3600e3, async () => {
      const tries = [["FRED API", () => fredApi(id)], ["FRED CSV", () => fredCsv(id)]];
      if (BLS[id]) tries.push(["BLS " + BLS[id], () => blsSeries(BLS[id])]);
      const errs = [];
      for (const [source, fn] of tries) {
        try {
          const rows = await fn();
          if (rows.length < 5) throw new Error("too short");
          note("fred", true, id + " " + rows.at(-1).d, Date.now() - t0);
          const out = { id, rows: rows.slice(-800), source, asOf: rows.at(-1).d, fetchedAt: new Date().toISOString() };
          lastgood.set("fred:" + id, out);
          if (store) store.saveCache("fred:" + id, out, Date.now()).catch(() => {});
          return out;
        } catch (e) { errs.push(source + ": " + e.message); }
      }
      throw new Error(errs.join("; "));
    });
  } catch (e) {
    note("fred", false, id, Date.now() - t0, e);
    let prev = lastgood.get("fred:" + id);
    if (!(prev && prev.value) && store) { try { const c = await store.loadCache(); if (c["fred:" + id]) prev = { value: c["fred:" + id].data, at: c["fred:" + id].at }; } catch {} }
    if (prev && prev.value && Array.isArray(prev.value.rows) && prev.value.rows.length) {
      return { ...prev.value, stale: true, cachedAt: prev.at, note: "cached last-good as of " + prev.value.asOf };
    }
    return { id, error: e.message, source: "FRED" };
  }
}

async function probe() {
  const jobs = [
    ["nasdaq-quote", () => nasdaqInfo("SPY")],
    ["nasdaq-chart", () => chart("SPY")],
    ["nasdaq-options", () => options("SPY")],
    ["treasury", () => treasury()],
    ["cnn", () => fearGreed()],
    ["fred", () => fred("DGS10")],
  ];
  await Promise.all(jobs.map(async ([, fn]) => { try { await fn(); } catch { /* status already recorded */ } }));
  return { at: new Date().toISOString(), feeds: Object.values(feeds) };
}
function sources() { return { at: new Date().toISOString(), feeds: Object.values(feeds) }; }

module.exports = { setQuoteHook, optionsBook, _parseExpiryLabel: parseExpiryLabel, _fetchJson: fetchJson, _yahooCrumb: yahooCrumb, _withIv: withIv, _num: num, _assetClasses: assetClasses, chart, options, nasdaqInfo, fearGreed, treasury, fred, probe, sources, _parseHist: parseHistRows, _parseExpiry: parseExpiryLabel, _parseCboe: parseCboeCsv, _cache: cache, CBOE_INDEX };
