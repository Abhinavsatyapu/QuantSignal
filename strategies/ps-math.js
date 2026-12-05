'use strict';
// Pullback-Squeeze Weekly Long, v2 rules. Pure functions, no I/O.
// Matches the Python re-test (data/pullback/summary.json): signals on the Friday close of daily OHLC bars,
// buy the next session's open, 8% stop checked on daily lows (fill at the stop or the gap open if lower),
// otherwise sell at the close of the last session of that week. 5 bp cost per side.

const RULES = Object.freeze({
  version: 'v2',
  closeStrength: 0.8,   // Friday close in the top 20% of the week's high-low range
  squeezeWeeks: 1,      // this week's range % narrower than last week's
  stopPct: 0.08,
  maxNames: 8,
  positionUsd: 15000,
  costPerSide: 0.0005,
  account: 240000,
});

const UNIVERSE = Object.freeze(`AAPL MSFT NVDA AMZN GOOGL META TSLA AVGO AMD NFLX ORCL CRM ADBE INTC CSCO QCOM TXN MU AMAT
LRCX KLAC SHOP PLTR UBER ABNB SNOW COIN PANW CRWD NOW INTU JPM BAC WFC GS MS C V MA PYPL
UNH JNJ PFE MRK ABBV LLY AMGN GILD BMY CVS WMT COST HD LOW TGT NKE SBUX MCD KO PEP PG
DIS XOM CVX COP BA CAT DE GE HON LMT RTX UPS FDX T VZ`.split(/\s+/).filter(Boolean));

const ML_FEATURES = ['sq', 'rng_rel', 'clpos', 'pb', 'trend', 'rsi', 'atr', 'ret4', 'q_above50', 'q_above200', 'q_ret20', 'vix'];

function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** Friday that ends the Mon–Fri week containing `ymd` (Sat/Sun map back to the Friday before). */
function weekFriday(ymd) {
  const dow = new Date(ymd + 'T00:00:00Z').getUTCDay();
  const delta = dow === 6 ? -1 : dow === 0 ? -2 : 5 - dow;
  return addDays(ymd, delta);
}

function sma(values, n, i) {
  if (i + 1 < n) return NaN;
  let s = 0;
  for (let k = i - n + 1; k <= i; k++) s += values[k];
  return s / n;
}

/** Wilder-style RSI using an exponential mean with alpha = 1/n, like pandas ewm(alpha=1/n). */
function rsiSeries(closes, n = 14) {
  const out = new Array(closes.length).fill(NaN);
  const a = 1 / n;
  let up = 0, dn = 0, wsum = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    // adjust=True weighting: running weighted means
    wsum = wsum * (1 - a) + 1;
    up = up * (1 - a) + Math.max(d, 0);
    dn = dn * (1 - a) + Math.max(-d, 0);
    const u = up / wsum, v = dn / wsum;
    out[i] = v === 0 ? 100 : 100 - 100 / (1 + u / v);
  }
  return out;
}

/** Daily bars (sorted, {date, open, high, low, close}) -> weekly rows with the features used by the rules and the ML log. */
function weeklyRows(bars) {
  const c = bars.map((b) => b.close);
  const rsi = rsiSeries(c);
  const day = bars.map((b, i) => ({
    s20: sma(c, 20, i), s50: sma(c, 50, i), s200: sma(c, 200, i), rsi: rsi[i],
    atr: (() => { if (i < 13) return NaN; let s = 0; for (let k = i - 13; k <= i; k++) s += bars[k].high - bars[k].low; return s / 14 / c[i]; })(),
  }));
  const weeks = [];
  let cur = null;
  bars.forEach((b, i) => {
    const wk = weekFriday(b.date);
    if (!cur || cur.week !== wk) {
      cur = { week: wk, first: i, last: i, hi: b.high, lo: b.low, op: b.open };
      weeks.push(cur);
    }
    cur.last = i; cur.hi = Math.max(cur.hi, b.high); cur.lo = Math.min(cur.lo, b.low);
  });
  return weeks.map((w, k) => {
    const i = w.last, cl = c[i], d = day[i];
    const rng = (w.hi - w.lo) / cl;
    return { week: w.week, day: bars[i].date, lastIdx: i, hi: w.hi, lo: w.lo, cl, rng, ...d };
  }).map((w, k, arr) => {
    const prev = (j) => (k - j >= 0 ? arr[k - j].rng : NaN);
    const n1 = w.rng < prev(1), n2 = n1 && w.rng < prev(2), n3 = n2 && w.rng < prev(3);
    let rel = NaN;
    if (k >= 9) { let s = 0; for (let j = 0; j < 10; j++) s += arr[k - j].rng; rel = w.rng / (s / 10); }
    const back4 = k >= 4 ? arr[k - 4].cl : NaN;
    return {
      ...w,
      sq: (n1 ? 1 : 0) + (n2 ? 1 : 0) + (n3 ? 1 : 0),
      rng_rel: rel,
      clpos: w.hi > w.lo ? (w.cl - w.lo) / (w.hi - w.lo) : NaN,
      pb: w.cl / w.s50 - 1,
      trend: w.s50 / w.s200 - 1,
      ret4: w.cl / back4 - 1,
    };
  });
}

/** Market regime on a date: QQQ vs its 50/200-day averages, 20-day return, VIX close. */
function marketOn(qqqBars, vixBars, ymd) {
  let i = -1;
  for (let k = 0; k < qqqBars.length; k++) if (qqqBars[k].date <= ymd) i = k; else break;
  const c = qqqBars.map((b) => b.close);
  let vix = NaN;
  for (const b of vixBars || []) if (b.date <= ymd) vix = b.close; else break;
  if (i < 0) return { q_above50: null, q_above200: null, q_ret20: NaN, vix };
  const s50 = sma(c, 50, i), s200 = sma(c, 200, i);
  return {
    q_above50: Number.isFinite(s50) ? c[i] > s50 : null,
    q_above200: Number.isFinite(s200) ? c[i] > s200 : null,
    q_ret20: i >= 20 ? c[i] / c[i - 20] - 1 : NaN,
    vix,
    qqq: c[i], qqq50: s50,
  };
}

function trendPullback(w) {
  return w.s50 > w.s200 && w.s20 < w.s50;
}

/** v2 entry test on one weekly row plus the market regime on that Friday. */
function checkSignal(w, mkt, rules = RULES) {
  const tests = [
    { id: 'trend', label: '50-day > 200-day, close > 200-day', pass: w.s50 > w.s200 && w.cl > w.s200 },
    { id: 'pullback', label: '20-day < 50-day', pass: w.s20 < w.s50 },
    { id: 'squeeze', label: "Range narrower than last week's", pass: w.sq >= rules.squeezeWeeks },
    { id: 'close', label: 'Close in top 20% of week', pass: w.clpos >= rules.closeStrength },
    { id: 'regime', label: 'QQQ above its 50-day', pass: mkt.q_above50 === true },
  ];
  return { pass: tests.every((t) => t.pass), tests };
}

function features(w, mkt) {
  const f = {
    sq: w.sq, rng_rel: w.rng_rel, clpos: w.clpos, pb: w.pb, trend: w.trend, rsi: w.rsi, atr: w.atr, ret4: w.ret4,
    q_above50: mkt.q_above50 ? 1 : 0, q_above200: mkt.q_above200 ? 1 : 0, q_ret20: mkt.q_ret20, vix: mkt.vix,
  };
  for (const k of ML_FEATURES) if (!Number.isFinite(f[k])) return null;
  return f;
}

/** Rank qualifying names (tightest range vs its 10-week average first) and keep at most maxNames. */
function pick(cands, rules = RULES) {
  return cands.slice().sort((a, b) => (a.rng_rel - b.rng_rel) || a.tkr.localeCompare(b.tkr)).slice(0, rules.maxNames);
}

/**
 * Walk a position through completed daily bars.
 * Returns {state:'pending'} until the entry session exists, then 'open' or 'closed' with fills.
 */
function walkPosition(bars, signalFriday, rules = RULES) {
  const iEntry = bars.findIndex((b) => b.date > signalFriday);
  if (iEntry < 0) return { state: 'pending' };
  const entryBar = bars[iEntry];
  const entry = entryBar.open;
  const wk = weekFriday(entryBar.date);
  const stop = entry * (1 - rules.stopPct);
  let lastIn = null;
  for (let i = iEntry; i < bars.length; i++) {
    const b = bars[i];
    if (weekFriday(b.date) !== wk) {
      // the week ended on the previous session
      return closeAt(lastIn, lastIn.close, 'week close');
    }
    if (b.low <= stop) return closeAt(b, Math.min(stop, b.open), 'stop');
    lastIn = b;
    if (b.date === wk) return closeAt(b, b.close, 'Friday close');
  }
  return { state: 'open', entryDate: entryBar.date, entry, stop, week: wk, last: lastIn && lastIn.close, lastDate: lastIn && lastIn.date };

  function closeAt(bar, px, reason) {
    return { state: 'closed', entryDate: entryBar.date, entry, stop, week: wk, exitDate: bar.date, exit: px, reason };
  }
}

function pnlFor(entry, exit, usd = RULES.positionUsd, cost = RULES.costPerSide) {
  const sh = usd / entry;
  const gross = sh * (exit - entry);
  const fees = cost * usd + cost * sh * exit;
  return { shares: sh, gross, fees, pnl: gross - fees, retPct: (exit / entry - 1 - 2 * cost) * 100 };
}

function stats(closed, account = RULES.account) {
  const rows = closed.slice().sort((a, b) => String(a.exitDate).localeCompare(String(b.exitDate)));
  const p = rows.map((r) => r.pnl);
  const wins = p.filter((x) => x > 0), losses = p.filter((x) => x <= 0);
  const gw = wins.reduce((s, x) => s + x, 0), gl = losses.reduce((s, x) => s + x, 0);
  let eq = account, peak = account, dd = 0;
  const byWeek = new Map();
  for (const r of rows) byWeek.set(r.exitWeek || r.exitDate, (byWeek.get(r.exitWeek || r.exitDate) || 0) + r.pnl);
  const curve = [];
  for (const [wk, v] of byWeek) { eq += v; peak = Math.max(peak, eq); dd = Math.min(dd, eq / peak - 1); curve.push({ week: wk, equity: eq }); }
  return {
    closed: rows.length, wins: wins.length, losses: losses.length,
    winRate: rows.length ? wins.length / rows.length : null,
    profitFactor: gl < 0 ? gw / -gl : null,
    pnl: gw + gl, maxDdPct: dd * 100, avgWin: wins.length ? gw / wins.length : 0, avgLoss: losses.length ? gl / losses.length : 0,
    stops: rows.filter((r) => r.reason === 'stop').length, curve,
  };
}

module.exports = {
  RULES, UNIVERSE, ML_FEATURES, addDays, weekFriday, sma, rsiSeries, weeklyRows, marketOn, trendPullback,
  checkSignal, features, pick, walkPosition, pnlFor, stats,
};
