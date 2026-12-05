'use strict';
// Pullback-Squeeze Weekly Long: watch-only paper book. No broker, no API keys, no orders.
// Each cycle (worker every 5 minutes, cron watchdog, web start-up) works only from completed daily bars:
//   1. after the Friday close, scan the universe and book up to 8 names as pending paper trades;
//   2. fill each at the next session's open, stop it at -8% on daily lows, or sell at the week's last close;
//   3. log every uptrend+pullback candidate with its features for the ML model, label it once its week is done;
//   4. retrain the shadow model once a day.
// Because everything comes from completed bars, a cycle after downtime catches up on its own.

const fs = require('fs');
const path = require('path');
const log = require('./log');
const m = require('./ps-math');
const market = require('./ps-market');
const ml = require('./strategy-ml');

const STRATEGY = 'pullback_squeeze';
const DATA_TTL_MS = 60 * 60 * 1000;
const LOCK_TTL_MS = 5.5 * 60 * 1000;

const SQLITE = `
CREATE TABLE IF NOT EXISTS pullback_squeeze_positions (
  id TEXT PRIMARY KEY, signal_week TEXT NOT NULL, tkr TEXT NOT NULL, status TEXT NOT NULL,
  payload TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pullback_squeeze_scans (
  week TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pullback_squeeze_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);`;
const PG = [
  `CREATE TABLE IF NOT EXISTS pullback_squeeze_positions (
    id TEXT PRIMARY KEY, signal_week TEXT NOT NULL, tkr TEXT NOT NULL, status TEXT NOT NULL,
    payload TEXT NOT NULL, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS pullback_squeeze_scans (week TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS pullback_squeeze_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at BIGINT NOT NULL)`,
];

let deps = {};
let ioPromise = null;
let dataCache = { at: 0, data: null, inflight: null };
let seedCache = null;

function setDepsForTest(next) { deps = next || {}; ioPromise = null; dataCache = { at: 0, data: null, inflight: null }; }
const nowDate = () => (deps.now ? deps.now() : new Date());

function getIo() {
  if (deps.io) return Promise.resolve(deps.io);
  if (!ioPromise) {
    const { sqliteIo, pgIo, makePool } = require('./box-store');
    ioPromise = (async () => {
      if (process.env.DATABASE_URL) {
        const pool = makePool();
        for (const s of PG) await pool.query(s);
        const io = pgIo(pool); io.durable = true; return io;
      }
      const db = require('./db').db; db.exec(SQLITE);
      const io = sqliteIo(db); io.durable = false; return io;
    })().catch((e) => { ioPromise = null; throw e; });
  }
  return ioPromise;
}

const J = (v) => JSON.stringify(v);
const P = (row) => { if (!row) return null; const o = { ...row }; for (const k of ['payload', 'value']) if (typeof o[k] === 'string') { try { o[k] = JSON.parse(o[k]); } catch { /* raw */ } } return o; };

async function getMeta(key) { const io = await getIo(); const r = P(await io.get('SELECT value FROM pullback_squeeze_meta WHERE key=?', [key])); return r ? r.value : null; }
async function setMeta(key, value) {
  const io = await getIo();
  await io.run(`INSERT INTO pullback_squeeze_meta(key, value, updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`, [key, J(value), Date.now()]);
}
async function listPositions() { const io = await getIo(); return (await io.all('SELECT * FROM pullback_squeeze_positions ORDER BY signal_week DESC, tkr')).map(P); }
async function listScans(n = 12) { const io = await getIo(); return (await io.all('SELECT * FROM pullback_squeeze_scans ORDER BY week DESC LIMIT ?', [n])).map(P); }

async function loadData(force = false) {
  if (deps.data) return deps.data();
  if (!force && dataCache.data && Date.now() - dataCache.at < DATA_TTL_MS) return dataCache.data;
  if (dataCache.inflight) return dataCache.inflight;
  dataCache.inflight = market.loadAll(m.UNIVERSE, { now: nowDate() }).then((d) => {
    dataCache = { at: Date.now(), data: d, inflight: null }; return d;
  }).catch((e) => { dataCache.inflight = null; throw e; });
  return dataCache.inflight;
}

/** Weekly rows per ticker, plus the latest completed Friday (the week whose last session is in the data and has ended). */
function analyse(data) {
  const out = {};
  for (const [tkr, bars] of Object.entries(data.stocks)) if (bars && bars.length > 220) out[tkr] = { bars, weeks: m.weeklyRows(bars) };
  return out;
}

function lastCompletedWeek(data, now) {
  const last = data.lastCompleted;
  if (!last) return null;
  const wk = m.weekFriday(last);
  const et = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  // the week is complete once its Friday is in the data, or calendar time has moved past that Friday (holiday Friday)
  if (last === wk || et > wk) return wk;
  return m.addDays(wk, -7);
}

function scanWeek(an, data, week) {
  const mkt = m.marketOn(data.qqq, data.vix, week);
  const cands = [], logged = [];
  for (const [tkr, a] of Object.entries(an)) {
    const w = a.weeks.find((x) => x.week === week);
    if (!w || !Number.isFinite(w.s200)) continue;
    if (m.trendPullback(w)) {
      const f = m.features(w, mkt);
      if (f) logged.push({ tkr, week, features: f });
    }
    const sig = m.checkSignal(w, mkt);
    if (sig.pass) cands.push({ tkr, week, rng_rel: w.rng_rel, close: w.cl, clpos: w.clpos, sq: w.sq, pb: w.pb, rsi: w.rsi, features: m.features(w, mkt) });
  }
  return { mkt, cands, picks: m.pick(cands), logged };
}

/** Near-miss board for the page: names in trend + pullback this week and which tests they pass. */
function watchlist(an, data, week) {
  const mkt = m.marketOn(data.qqq, data.vix, week);
  const rows = [];
  for (const [tkr, a] of Object.entries(an)) {
    const w = a.weeks.find((x) => x.week === week);
    if (!w || !Number.isFinite(w.s200) || !(w.s50 > w.s200)) continue;
    const sig = m.checkSignal(w, mkt);
    rows.push({ tkr, passed: sig.tests.filter((t) => t.pass).length, pass: sig.pass, tests: sig.tests.map((t) => ({ id: t.id, pass: t.pass })),
      close: w.cl, clpos: w.clpos, rng_rel: w.rng_rel, pb: w.pb, rsi: w.rsi, features: m.features(w, mkt) });
  }
  return { mkt, rows: rows.sort((a, b) => b.passed - a.passed || (a.rng_rel - b.rng_rel)) };
}

function seedRows() {
  if (!seedCache) seedCache = ml.readSeed('pullback/ml_seed.csv', m.ML_FEATURES, 'day', 'win', 'ret');
  return seedCache;
}

async function runCycle({ owner = 'manual', force = false } = {}) {
  const io = await getIo();
  const now = nowDate();
  const lock = await getMeta('lock');
  if (!force && lock && lock.until > Date.now() && lock.owner !== owner) return { skipped: true, reason: 'lock held' };
  await setMeta('lock', { owner, until: Date.now() + LOCK_TTL_MS });
  const result = { owner, booked: 0, filled: 0, closed: 0, logged: 0, labeled: 0, errors: [] };
  try {
    const data = await loadData();
    const missing = Object.keys(data.errors || {});
    if (!data.qqq || data.qqq.length < 220) throw new Error('QQQ history unavailable: ' + (data.errors.QQQ || 'no bars'));
    const an = analyse(data);
    const week = lastCompletedWeek(data, now);

    // 1. scan the latest completed week once
    if (week && !(await io.get('SELECT week FROM pullback_squeeze_scans WHERE week=?', [week]))) {
      const s = scanWeek(an, data, week);
      for (const c of s.picks) {
        const r = await io.run(`INSERT INTO pullback_squeeze_positions(id, signal_week, tkr, status, payload, created_at, updated_at)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
        [week + ':' + c.tkr, week, c.tkr, 'pending', J({ signal: c, rules: m.RULES.version }), Date.now(), Date.now()]);
        result.booked += r.changes;
      }
      for (const l of s.logged) {
        const picked = s.picks.some((p) => p.tkr === l.tkr);
        if (await ml.logEvent({ strategy: STRATEGY, key: week + ':' + l.tkr, kind: picked ? 'trade' : 'candidate', date: week, features: l.features, meta: { tkr: l.tkr, picked } })) result.logged += 1;
      }
      const wl = watchlist(an, data, week).rows.slice(0, 25).map(({ features, ...x }) => x);
      await io.run('INSERT INTO pullback_squeeze_scans(week, payload, created_at) VALUES(?,?,?) ON CONFLICT(week) DO NOTHING',
        [week, J({ market: s.mkt, candidates: s.cands.map(({ features, ...x }) => x), picks: s.picks.map((p) => p.tkr), universe: Object.keys(an).length, missing, watchlist: wl }), Date.now()]);
      log.info('ps.scan', { week, candidates: s.cands.length, picks: s.picks.map((p) => p.tkr) });
    }

    // 2. walk pending/open positions through completed bars
    for (const pos of (await listPositions()).filter((p) => p.status === 'pending' || p.status === 'open')) {
      const bars = data.stocks[pos.tkr];
      if (!bars || !bars.length) { result.errors.push(pos.tkr + ': no bars'); continue; }
      const st = m.walkPosition(bars, pos.signal_week);
      if (st.state === 'pending') continue;
      const payload = { ...pos.payload, entryDate: st.entryDate, entry: st.entry, stop: st.stop, tradeWeek: st.week };
      if (st.state === 'open') {
        payload.last = st.last; payload.lastDate = st.lastDate;
        if (Number.isFinite(st.last)) payload.unrealized = m.pnlFor(st.entry, st.last).pnl;
        if (pos.status === 'pending') result.filled += 1;
        await io.run('UPDATE pullback_squeeze_positions SET status=?, payload=?, updated_at=? WHERE id=?', ['open', J(payload), Date.now(), pos.id]);
      } else {
        const pnl = m.pnlFor(st.entry, st.exit);
        Object.assign(payload, { exit: st.exit, exitDate: st.exitDate, reason: st.reason, ...pnl, exitWeek: st.week });
        delete payload.unrealized;
        await io.run('UPDATE pullback_squeeze_positions SET status=?, payload=?, updated_at=? WHERE id=?', ['closed', J(payload), Date.now(), pos.id]);
        result.closed += 1;
        log.info('ps.close', { tkr: pos.tkr, week: pos.signal_week, reason: st.reason, pnl: pnl.pnl });
      }
    }

    // 3. label ML rows whose trade week is finished (same fills as the backtest, 8% stop)
    for (const e of await ml.unlabeled(STRATEGY)) {
      const tkr = e.meta && e.meta.tkr;
      const bars = data.stocks[tkr];
      if (!bars) continue;
      const st = m.walkPosition(bars, e.event_date);
      if (st.state !== 'closed') continue;
      const ret = st.exit / st.entry - 1 - 2 * m.RULES.costPerSide;
      await ml.setLabel(STRATEGY, e.key, ret > 0, ret);
      result.labeled += 1;
    }

    // 4. retrain the shadow model at most once a day
    try { await ml.maybeTrain(STRATEGY, m.ML_FEATURES, seedRows(), getMeta, setMeta); }
    catch (e) { result.errors.push('ml: ' + e.message); log.error('ps.ml_train_failed', { error: e.message }); }

    if (missing.length) result.errors.push('no data for ' + missing.join(', '));
    await setMeta('last_run', { at: new Date().toISOString(), owner, ...result, dataAsOf: data.lastCompleted, sources: summarizeSources(data.sources) });
    return result;
  } catch (e) {
    await setMeta('last_run', { at: new Date().toISOString(), owner, error: e.message });
    await setMeta('last_error', { at: new Date().toISOString(), message: e.message });
    throw e;
  } finally {
    await setMeta('lock', { owner, until: 0 });
  }
}

function summarizeSources(src) {
  const out = {};
  for (const v of Object.values(src || {})) out[v || 'failed'] = (out[v || 'failed'] || 0) + 1;
  return out;
}

let backtestCache = null;
function backtest() {
  if (backtestCache) return backtestCache;
  const dir = path.join(__dirname, '..', 'data', 'pullback');
  const summary = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8'));
  const lines = fs.readFileSync(path.join(dir, 'trades_v2.csv'), 'utf8').trim().split(/\r?\n/).slice(1);
  const byWeek = new Map();
  for (const l of lines) { const [day, , , pnl] = l.split(','); byWeek.set(day, (byWeek.get(day) || 0) + Number(pnl)); }
  let eq = 240000; const curve = [];
  for (const [d, v] of [...byWeek].sort()) { eq += v; curve.push({ date: d, equity: eq / 240000 }); }
  backtestCache = { ...summary, curve };
  return backtestCache;
}

async function dashboard({ fresh = false } = {}) {
  const io = await getIo();
  const positions = await listPositions();
  const scans = await listScans(8);
  const lastRun = await getMeta('last_run');
  const lastError = await getMeta('last_error');
  let watch = null, mlModel = null;
  try {
    const data = await loadData(fresh);
    const an = analyse(data);
    const week = lastCompletedWeek(data, nowDate());
    mlModel = await ml.loadModel(STRATEGY);
    const wl = watchlist(an, data, week);
    watch = { week, dataAsOf: data.lastCompleted, market: wl.mkt, sources: summarizeSources(data.sources), errors: data.errors,
      rows: wl.rows.slice(0, 40).map(({ features, ...r }) => ({ ...r, ml: ml.score(mlModel, features) })) };
  } catch (e) { watch = { error: e.message }; }
  const open = positions.filter((p) => p.status === 'open' || p.status === 'pending');
  const closed = positions.filter((p) => p.status === 'closed').map((p) => ({ tkr: p.tkr, week: p.signal_week, ...p.payload }));
  return {
    name: 'Pullback-Squeeze Weekly Long', status: 'watch-only', paperOnly: true,
    note: 'Watch only. Over 2010–2026 the original rules barely beat buying random uptrend stocks, and lost money in 2015–2022. v2 rules cut the drawdown, but the edge is small, so this page paper-trades and logs data; it is not a signal to trade real money.',
    rules: m.RULES, durable: !!io.durable,
    lastRun, lastError, watch,
    open: open.map((p) => ({ id: p.id, tkr: p.tkr, week: p.signal_week, status: p.status, ...p.payload, ml: ml.score(mlModel, p.payload.signal && p.payload.signal.features) })),
    closed: closed.slice(0, 200), stats: m.stats(closed),
    scans: scans.map((s) => ({ week: s.week, ...s.payload })),
    ml: await ml.summary(STRATEGY),
    backtest: backtest(),
    serverTime: new Date().toISOString(),
  };
}

/** Cheap summary for the Overview card: no market data download, only stored state. */
async function summaryLite() {
  const positions = await listPositions();
  const [scan] = await listScans(1);
  const lastRun = await getMeta('last_run');
  const closed = positions.filter((p) => p.status === 'closed').map((p) => ({ tkr: p.tkr, ...p.payload }));
  const open = positions.filter((p) => p.status === 'open' || p.status === 'pending');
  const bt = backtest();
  const mkt = scan && scan.payload && scan.payload.market;
  const RULE_LABELS = { trend: 'Uptrend (50d > 200d, close > 200d)', pullback: 'Pullback (20d < 50d)', squeeze: 'Squeeze (range < last week)', close: 'Strong close (top 20%)', regime: 'Market (QQQ > 50d)' };
  const pay = (scan && scan.payload) || {};
  return {
    week: scan ? scan.week : null,
    ruleLabels: RULE_LABELS,
    names: (pay.watchlist || []).slice(0, 15).map((r) => ({ tkr: r.tkr, buy: !!r.pass, passed: r.passed, close: r.close, tests: r.tests })),
    picks: pay.picks || [],
    openPositions: open.map((p) => ({ tkr: p.tkr, status: p.status, entry: p.payload.entry, stop: p.payload.stop, entryDate: p.payload.entryDate,
      action: p.status === 'pending' ? 'BUY at next open' : 'HOLD, sell Friday close or at stop', qty: p.payload.entry ? Math.floor(m.RULES.positionUsd / p.payload.entry) : null })),
    id: 'pullback-squeeze', name: 'Pullback-Squeeze Weekly Long', href: '/pullback-squeeze', kind: 'Stocks · weekly long', status: 'watch-only',
    state: open.length ? 'IN TRADE' : mkt && mkt.q_above50 === false ? 'OFF' : 'WAITING',
    stateDetail: open.length ? open.map((p) => p.tkr).join(', ') : mkt ? 'QQQ ' + (mkt.q_above50 ? 'above' : 'below') + ' its 50-day (week ' + scan.week + ')' : 'First scan after the Friday close',
    lastRunAt: lastRun && lastRun.at, lastError: lastRun && lastRun.error || null,
    paper: m.stats(closed),
    backtest: { winRate: bt.v2.winRate, profitFactor: bt.v2.profitFactor, maxDdPct: bt.v2.maxDdPct, trades: bt.v2.trades },
  };
}

/** Plain node:http handler for the Pullback-Squeeze and combined-summary endpoints. */
async function handle(req, res, url) {
  const p = url.pathname;
  if (!(p === '/api/pullback-squeeze' || p === '/api/pullback-squeeze/run' || p === '/api/strategies/summary')) return false;
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  try {
    if (p === '/api/pullback-squeeze' && req.method === 'GET') send(200, await dashboard({ fresh: url.searchParams.get('fresh') === '1' }));
    else if (p === '/api/pullback-squeeze/run' && req.method === 'POST') send(200, await runCycle({ owner: 'manual', force: true }));
    else if (p === '/api/strategies/summary' && req.method === 'GET') {
      const out = await Promise.allSettled([require('./box').summaryLite(), summaryLite()]);
      send(200, { strategies: out.map((o, i) => (o.status === 'fulfilled' ? o.value
        : { id: i ? 'pullback-squeeze' : 'contango-shield', name: i ? 'Pullback-Squeeze Weekly Long' : 'Contango Shield', href: i ? '/pullback-squeeze' : '/contango-shield', state: 'ERROR', stateDetail: o.reason && o.reason.message })) });
    } else send(404, { error: 'Not found' });
  } catch (e) {
    log.error('ps.http', { path: p, error: e.message });
    send(e.status || 500, { error: e.message });
  }
  return true;
}

module.exports = { handle, runCycle, dashboard, summaryLite, setDepsForTest, lastCompletedWeek, scanWeek, analyse, STRATEGY, SQLITE };
