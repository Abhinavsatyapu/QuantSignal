'use strict';
// Daily OHLC for the Pullback-Squeeze universe, QQQ and VIX from free public sources (no API keys).
// Yahoo chart (query1, then query2), then Stooq CSV; VIX falls back to Cboe's CSV. Each source is retried.

const log = require('./log');
const boxMarket = require('./box-market');

let deps = { fetch: (u, o) => fetch(u, o), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
function setDeps(next) { deps = { ...deps, ...(next || {}) }; }

function ymdNY(sec) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(sec * 1000));
}

async function getText(url) {
  const r = await deps.fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 QuantSignal', Accept: '*/*' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.text();
}

function parseYahooOhlc(json) {
  const res = json && json.chart && json.chart.result && json.chart.result[0];
  if (!res) throw new Error('empty chart');
  const q = (res.indicators && res.indicators.quote && res.indicators.quote[0]) || {};
  const out = [];
  (res.timestamp || []).forEach((t, i) => {
    const o = +q.open[i], h = +q.high[i], l = +q.low[i], c = +q.close[i];
    if ([o, h, l, c].every((v) => Number.isFinite(v) && v > 0)) out.push({ date: ymdNY(t), open: o, high: h, low: l, close: c });
  });
  if (out.length < 60) throw new Error('too few bars');
  return out;
}

function parseStooqOhlc(text) {
  const out = [];
  for (const line of String(text).trim().split(/\r?\n/).slice(1)) {
    const [date, o, h, l, c] = line.split(',');
    const v = [o, h, l, c].map(Number);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && v.every((x) => x > 0)) out.push({ date, open: v[0], high: v[1], low: v[2], close: v[3] });
  }
  if (out.length < 60) throw new Error('too few stooq rows');
  return out.slice(-600);
}

async function retry(fn, tries = 2) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) { last = e; if (i < tries - 1) await deps.sleep(500 * (i + 1)); }
  }
  throw last;
}

async function loadOhlc(symbol) {
  const sources = [
    ['yahoo-query1', async () => parseYahooOhlc(JSON.parse(await getText(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=2y&interval=1d`)))],
    ['yahoo-query2', async () => parseYahooOhlc(JSON.parse(await getText(`https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=2y&interval=1d`)))],
    ['stooq', async () => parseStooqOhlc(await getText(`https://stooq.com/q/d/l/?s=${symbol.toLowerCase().replace('^', '')}.us&i=d`))],
  ];
  const errors = [];
  for (const [name, run] of sources) {
    try { return { bars: await retry(run), source: name, errors }; }
    catch (e) { errors.push(name + ': ' + e.message); }
  }
  log.warn('ps.ohlc_failed', { symbol, errors });
  return { bars: [], source: null, errors };
}

async function loadVix() {
  try {
    const r = await loadOhlc('^VIX');
    if (r.bars.length) return r;
  } catch { /* fall through */ }
  try {
    const text = await getText('https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv');
    const { bars } = boxMarket.parseCboeHistory(text);
    return { bars: bars.slice(-600).map((b) => ({ date: b.date, open: b.close, high: b.close, low: b.close, close: b.close })), source: 'cboe-csv', errors: [] };
  } catch (e) { return { bars: [], source: null, errors: ['cboe: ' + e.message] }; }
}

/** Load everything with limited concurrency. Drops an in-progress session so only completed bars are used. */
async function loadAll(symbols, { now = new Date(), concurrency = 4 } = {}) {
  const et = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const p = Object.fromEntries(et.map((x) => [x.type, x.value]));
  const today = `${p.year}-${p.month}-${p.day}`;
  const open = p.weekday !== 'Sat' && p.weekday !== 'Sun' && (Number(p.hour) * 60 + Number(p.minute)) < 16 * 60 + 5;
  const trim = (bars) => (open && bars.length && bars[bars.length - 1].date === today ? bars.slice(0, -1) : bars);

  const out = { stocks: {}, sources: {}, errors: {} };
  const queue = symbols.slice();
  async function worker() {
    while (queue.length) {
      const s = queue.shift();
      const r = await loadOhlc(s);
      out.stocks[s] = trim(r.bars); out.sources[s] = r.source;
      if (!r.bars.length) out.errors[s] = r.errors.join('; ');
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  const q = await loadOhlc('QQQ');
  const v = await loadVix();
  out.qqq = trim(q.bars); out.vix = trim(v.bars);
  out.sources.QQQ = q.source; out.sources.VIX = v.source;
  if (!q.bars.length) out.errors.QQQ = q.errors.join('; ');
  if (!v.bars.length) out.errors.VIX = v.errors.join('; ');
  out.loadedAt = new Date().toISOString();
  out.lastCompleted = out.qqq.length ? out.qqq[out.qqq.length - 1].date : null;
  return out;
}

module.exports = { setDeps, loadOhlc, loadAll, parseYahooOhlc, parseStooqOhlc };
