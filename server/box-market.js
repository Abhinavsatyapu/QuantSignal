'use strict';
// SPY / VIX / VIX3M history and the SPY put chain. Each source is retried with backoff, then the next source is tried.
// The chain credit is the natural market (short bid − long ask). The model is only used when every chain source fails.

const log = require('./log');
const math = require('./box-math');

let deps = {
  fetch: (url, opts) => fetch(url, opts),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  backoff: (i) => 400 * (2 ** i),
  chain: null,
};

function setMarketDeps(next) {
  deps = { ...deps, ...(next || {}) };
}

async function withRetry(label, fn, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); }
    catch (e) {
      last = e;
      log.warn('box.fetch_retry', { label, attempt: i + 1, error: e.message });
      if (i < tries - 1) await deps.sleep(deps.backoff(i));
    }
  }
  throw last;
}

async function fetchText(url) {
  const r = await deps.fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 QuantSignal', Accept: 'text/csv,application/json,*/*' },
    signal: AbortSignal.timeout(15000),
    redirect: 'follow',
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.text();
}

async function fetchJson(url) {
  const text = await fetchText(url);
  try { return JSON.parse(text); }
  catch { throw new Error('not JSON'); }
}

function ymdFromUnix(sec) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(sec * 1000));
}

function parseYahooChart(json) {
  const result = json && json.chart && json.chart.result && json.chart.result[0];
  if (!result) throw new Error('empty chart');
  const ts = result.timestamp || [];
  const closes = (result.indicators && result.indicators.quote && result.indicators.quote[0] && result.indicators.quote[0].close) || [];
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const close = Number(closes[i]);
    if (Number.isFinite(close) && close > 0) bars.push({ date: ymdFromUnix(ts[i]), close });
  }
  if (!bars.length) throw new Error('no closes');
  const last = Number(result.meta && result.meta.regularMarketPrice);
  return { bars, lastPrice: Number.isFinite(last) && last > 0 ? last : null };
}

function parseStooq(text) {
  const lines = String(text).trim().split(/\r?\n/);
  const bars = [];
  for (const line of lines.slice(1)) {
    const [date, , , , close] = line.split(',');
    const c = Number(close);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && c > 0) bars.push({ date, close: c });
  }
  if (!bars.length) throw new Error('no stooq rows');
  return { bars, lastPrice: bars[bars.length - 1].close };
}

function parseCboeHistory(text) {
  const lines = String(text).trim().split(/\r?\n/);
  const bars = [];
  for (const line of lines.slice(1)) {
    const cols = line.split(',');
    if (cols.length < 5) continue;
    const raw = cols[0].trim();
    let date = raw;
    const mdy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
    if (mdy) date = `${mdy[3]}-${mdy[1].padStart(2, '0')}-${mdy[2].padStart(2, '0')}`;
    const close = Number(cols[4]);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && close > 0) bars.push({ date, close });
  }
  if (!bars.length) throw new Error('no cboe rows');
  return { bars, lastPrice: bars[bars.length - 1].close };
}

function parseYahooOptions(json, shortK, longK) {
  const result = json && json.optionChain && json.optionChain.result && json.optionChain.result[0];
  const puts = (result && result.options && result.options[0] && result.options[0].puts) || [];
  const leg = (k) => {
    const p = puts.find((x) => Math.abs(Number(x.strike) - k) < 0.01);
    if (!p) return null;
    return { bid: Number(p.bid), ask: Number(p.ask), symbol: p.contractSymbol || null };
  };
  return { short: leg(shortK), long: leg(longK) };
}

async function yahooChart(symbol, host) {
  const url = `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=2y&interval=1d&includePrePost=false`;
  return parseYahooChart(await fetchJson(url));
}

async function loadSeries(label, loaders) {
  const errors = [];
  for (const loader of loaders) {
    try {
      const got = await withRetry(label + ':' + loader.name, loader.run);
      return { ...got, source: loader.name, errors };
    } catch (e) {
      errors.push(loader.name + ': ' + e.message);
      log.warn('box.series_source_failed', { label, source: loader.name, error: e.message });
    }
  }
  return { bars: [], lastPrice: null, source: null, errors };
}

function spyLoaders() {
  return [
    { name: 'yahoo-query1', run: () => yahooChart('SPY', 'query1.finance.yahoo.com') },
    { name: 'yahoo-query2', run: () => yahooChart('SPY', 'query2.finance.yahoo.com') },
    { name: 'stooq', run: async () => parseStooq(await fetchText('https://stooq.com/q/d/l/?s=spy.us&i=d')) },
  ];
}
function indexLoaders(symbol, cboeFile) {
  return [
    { name: 'yahoo-query1', run: () => yahooChart(symbol, 'query1.finance.yahoo.com') },
    { name: 'yahoo-query2', run: () => yahooChart(symbol, 'query2.finance.yahoo.com') },
    { name: 'cboe-csv', run: async () => parseCboeHistory(await fetchText('https://cdn.cboe.com/api/global/us_indices/daily_prices/' + cboeFile)) },
  ];
}

async function loadSnapshot(now = new Date()) {
  const spy = await loadSeries('SPY', spyLoaders());
  const vix = await loadSeries('VIX', indexLoaders('^VIX', 'VIX_History.csv'));
  const vix3m = await loadSeries('VIX3M', indexLoaders('^VIX3M', 'VIX3M_History.csv'));
  const snap = math.buildSnapshot({
    spyBars: spy.bars, vixBars: vix.bars, vix3mBars: vix3m.bars, now,
    lastPrice: spy.lastPrice, sources: { spy: spy.source, vix: vix.source, vix3m: vix3m.source },
  });
  snap.fetchErrors = [...spy.errors, ...vix.errors, ...vix3m.errors];
  return snap;
}

async function portalChain(expiry, shortK, longK) {
  const deriv = require('./derivatives');
  const chain = await deriv.getChain({ symbol: 'SPY', near: expiry, far: expiry });
  const puts = (chain.contracts || []).filter((c) => c.type === 'put' && c.expiry === expiry);
  const leg = (k) => {
    const c = puts.find((x) => Math.abs(Number(x.strike) - k) < 0.01);
    if (!c) return null;
    return { bid: Number(c.bid), ask: Number(c.ask), symbol: c.symbol || null };
  };
  const provider = chain.provider === 'alpaca' ? 'alpaca' : 'cboe';
  return { provider, short: leg(shortK), long: leg(longK) };
}

async function yahooChain(expiry, shortK, longK) {
  const root = 'https://query2.finance.yahoo.com/v7/finance/options/SPY';
  const first = await fetchJson(root);
  const dates = (first.optionChain && first.optionChain.result && first.optionChain.result[0] && first.optionChain.result[0].expirationDates) || [];
  const match = selectYahooExpiry(dates, expiry);
  if (match == null) throw new Error('Yahoo has no SPY chain for ' + expiry);
  const json = await fetchJson(root + '?date=' + match);
  return { provider: 'yahoo', ...parseYahooOptions(json, shortK, longK) };
}

function selectYahooExpiry(dates, expiry) {
  for (const sec of dates || []) {
    const utc = new Date(sec * 1000).toISOString().slice(0, 10);
    if (utc === expiry || ymdFromUnix(sec) === expiry) return sec;
  }
  return null;
}

async function loadCredit({ spy, vix, shortK, longK, expiry }) {
  const errors = [];
  const sources = deps.chain || [
    { name: 'portal', run: () => portalChain(expiry, shortK, longK) },
    { name: 'yahoo', run: () => yahooChain(expiry, shortK, longK) },
  ];
  for (const src of sources) {
    try {
      const got = await withRetry('chain:' + src.name, src.run);
      const natural = math.chainCredit(got.short, got.long);
      if (natural) {
        const source = got.provider || src.name;
        return { ...natural, source, errors };
      }
      errors.push(src.name + ': no positive natural credit');
    } catch (e) {
      errors.push(src.name + ': ' + e.message);
      log.warn('box.chain_source_failed', { source: src.name, error: e.message });
    }
  }
  const model = math.modelCredit(spy, shortK, longK, vix);
  log.warn('box.credit_model_fallback', { expiry, shortK, longK, errors });
  return { ...model, short: null, long: null, errors };
}

let liveCache = { at: 0, data: null, inflight: null };
let smaDay = { day: '', sma200: null, sma100: null, spyDate: null };
let yahooBackoffUntil = 0;

function resetLiveCache() {
  liveCache = { at: 0, data: null, inflight: null };
  smaDay = { day: '', sma200: null, sma100: null, spyDate: null };
  yahooBackoffUntil = 0;
}

async function yahooLast(symbol) {
  if (Date.now() < yahooBackoffUntil) { const e = new Error('HTTP 429'); e.status = 429; throw e; }
  const url = 'https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol) + '?range=1d&interval=1m';
  const r = await deps.fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 QuantSignal', Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  if (r.status === 429) {
    yahooBackoffUntil = Date.now() + 30000;
    const e = new Error('HTTP 429'); e.status = 429; throw e;
  }
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const parsed = parseYahooChart(await r.json());
  const price = parsed.lastPrice || (parsed.bars.length ? parsed.bars[parsed.bars.length - 1].close : null);
  if (!(price > 0)) throw new Error('no price');
  return price;
}

async function loadLiveQuotes(now = new Date()) {
  if (liveCache.data && Date.now() - liveCache.at < 1500) return liveCache.data;
  if (liveCache.inflight) return liveCache.inflight;
  liveCache.inflight = buildLiveQuotes(now).then((data) => {
    liveCache = { at: Date.now(), data, inflight: null };
    return data;
  }).catch((e) => {
    liveCache.inflight = null;
    if (liveCache.data) return { ...liveCache.data, stale: true, error: e.message };
    throw e;
  });
  return liveCache.inflight;
}

async function buildLiveQuotes(now) {
  const et = math.etParts(now);
  if (smaDay.day !== et.ymd || !(smaDay.sma100 > 0)) {
    try {
      const snap = await loadSnapshot(now);
      smaDay = { day: et.ymd, sma200: snap.sma200, sma100: snap.sma100, spyDate: snap.spyDate, vix: snap.vix, vix3m: snap.vix3m };
    } catch (e) { log.warn('box.live_sma_failed', { error: e.message }); }
  }
  let spy = null, spySource = null, stale = false;
  try {
    const alpaca = require('./alpaca');
    if (alpaca.configured()) {
      const book = await alpaca.stockSnapshots(['SPY']);
      if (book.SPY && book.SPY.price > 0) { spy = book.SPY.price; spySource = book.SPY.source; }
    }
  } catch (e) { log.warn('box.live_alpaca_failed', { error: e.message }); }
  if (!(spy > 0)) {
    try { spy = await yahooLast('SPY'); spySource = 'yahoo'; stale = true; }
    catch (e) { stale = true; if (liveCache.data) spy = liveCache.data.spy; }
  }
  let vix = smaDay.vix, vix3m = smaDay.vix3m;
  if (Date.now() >= yahooBackoffUntil) {
    try {
      const [a, b] = await Promise.all([yahooLast('^VIX'), yahooLast('^VIX3M')]);
      if (a > 0) vix = a;
      if (b > 0) vix3m = b;
    } catch { /* daily index levels remain; they may be delayed */ }
  } else stale = true;
  return {
    spy, spySource, vix, vix3m, sma200: smaDay.sma200, sma100: smaDay.sma100, smaDate: smaDay.spyDate,
    stale: stale || Date.now() < yahooBackoffUntil, yahooBackoff: Date.now() < yahooBackoffUntil,
    asOf: new Date().toISOString(),
  };
}

module.exports = {
  setMarketDeps, withRetry, parseYahooChart, parseStooq, parseCboeHistory, parseYahooOptions,
  loadSnapshot, loadCredit, selectYahooExpiry, loadLiveQuotes, resetLiveCache,
};
