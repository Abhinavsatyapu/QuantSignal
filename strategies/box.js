'use strict';
// Contango Shield paper book: Friday SPY put-spread decision, expiry settlement, and the 5-minute heartbeat.
// No broker client is imported and no order is sent. The worker and the Render cron call runHeartbeat;
// the web process only catch-up once at startup and serves the page.

const log = require('./log');
const math = require('./box-math');
const market = require('./box-market');
const backtest = require('./box-backtest');
const { openSqliteStore, openPostgresStore } = require('./box-store');
const plainError = (e) => String((e && e.message) || e || 'error').slice(0, 300);
const ml = require('./strategy-ml');

const ML_STRATEGY = 'contango_shield';
let seedCache = null;
function seedRows() {
  if (!seedCache) seedCache = ml.readSeed('box/ml_seed.csv', math.ML_FEATURES, 'week', 'win', 'ret_r');
  return seedCache;
}

const LOCK_TTL_MS = 5.5 * 60 * 1000;
const HEALTH_URL_DEFAULT = null; // runs inside the portal process; set BOX_HEALTH_URL only to ping another service
const SCHEDULER = {
  name: 'Contango Shield',
  paperOnly: true,
  heartbeat: 'Every 5 minutes inside the portal server, plus a catch-up on every start. A single-flight lock prevents double-logging a week.',
  evaluation: 'Friday 15:25–16:00 America/New_York. A restart inside that window still evaluates. After 16:00 ET the week is logged as missed and no spread is opened.',
  earlyExit: 'v2: after each close (Mon–Thu), if SPY closed below the short strike the paper spread is bought back at that close (model price at that day’s VIX).',
  settlement: 'The next Friday at or after 16:00 ET. Every check-in settles an open paper position whose expiry has passed, using that Friday’s SPY close.',
  ml: 'Every Friday decision (traded or skipped) is logged with its features and labeled after expiry. A shadow model retrains once a day.',
};

let deps = {};
let storePromise = null;
let liveCache = null;

function setDepsForTest(next) {
  deps = next || {};
  storePromise = null;
  liveCache = null;
  healthCache = { at: 0, data: null };
}

function getStore() {
  if (deps.store) return Promise.resolve(deps.store);
  if (!storePromise) {
    const opening = process.env.DATABASE_URL ? openPostgresStore() : Promise.resolve(openSqliteStore());
    storePromise = opening.catch((e) => { storePromise = null; throw e; });
  }
  return storePromise;
}

async function closeStore() {
  try {
    const s = await getStore();
    if (s.close) await s.close();
  } catch { /* already closed */ }
  storePromise = null;
}

function nowDate() {
  return deps.now ? deps.now() : new Date();
}

async function snapshot() {
  if (deps.market && deps.market.snapshot) return deps.market.snapshot(nowDate());
  return market.loadSnapshot(nowDate());
}

async function creditFor(snap, strike, expiry) {
  if (deps.market && deps.market.credit) return deps.market.credit({ ...snap, ...strike, expiry });
  return market.loadCredit({ spy: snap.spy, vix: snap.vix, shortK: strike.shortK, longK: strike.longK, expiry });
}

async function settleSpot(expiry, snap) {
  if (deps.market && deps.market.closeOn) return deps.market.closeOn(expiry);
  const fromBars = math.closeOn(snap && snap.bars, expiry);
  if (fromBars != null) return fromBars;
  const fresh = await market.loadSnapshot(nowDate());
  // Only a completed daily bar for that Friday. A live last price is not the expiry close.
  return math.closeOn(fresh.bars, expiry);
}

function buildProposal(snap, settings, week) {
  const g = math.gates(snap);
  if (!Number.isFinite(snap.spy) || !Number.isFinite(snap.vix)) return { gates: g, strike: { shortK: NaN, longK: NaN, width: NaN, sigma: NaN }, expiry: math.expiryFor(week), week };
  const strike = math.strikes(snap.spy, snap.vix);
  const expiry = math.expiryFor(week);
  return { gates: g, strike, expiry, week };
}

function attachCredit(proposal, settings, credit) {
  const { shortK, longK, width, sigma } = proposal.strike;
  const value = credit && Number(credit.value);
  const usable = Number.isFinite(value) && value > 0 && value < width && shortK > 1 && longK > 0;
  const views = usable ? math.sizingViews({ account: settings.account, riskPct: settings.riskPct, shortK, width, credit: value }) : [];
  const sized = views.find((v) => v.configured) || null;
  const n = sized ? sized.lots : 0;
  let action = 'open';
  let reason = null;
  if (!proposal.gates.all) { action = 'skip'; reason = proposal.gates.failures.join('; '); }
  else if (!usable) { action = 'skip'; reason = 'No positive credit inside the spread width'; }
  else if (n < 1) { action = 'skip'; reason = 'Risk budget covers less than 1 lot'; }
  const econ = math.economics({ shortK, width, credit: usable ? value : 0, n: Math.max(n, 0) });
  const table = usable ? math.payoffTable({ shortK, longK, credit: value, n: Math.max(n, 1), spot: proposal.spot || 0 }) : [];
  return {
    ...proposal,
    action,
    reason,
    sigma,
    shortK, longK, width,
    credit: usable ? value : null,
    creditSource: credit ? credit.source : null,
    quotes: credit ? { short: credit.short || null, long: credit.long || null, errors: credit.errors || [] } : null,
    lots: n,
    economics: econ,
    views,
    payoff: table,
  };
}

async function propose(settings) {
  const snap = await snapshot();
  const week = math.entryFriday(nowDate());
  const base = buildProposal(snap, settings, week);
  base.spot = snap.spy;
  base.snap = publicSnap(snap);
  if (!snap.complete) {
    return { ...base, action: 'unavailable', reason: (snap.warnings && snap.warnings.join('; ')) || 'Market data incomplete', credit: null, lots: 0, views: [], payoff: [] };
  }
  const cred = await creditFor(snap, base.strike, base.expiry);
  const out = { ...attachCredit(base, settings, cred), snap: publicSnap(snap) };
  Object.defineProperty(out, '__snap', { value: snap, enumerable: false });
  return out;
}

function publicSnap(snap) {
  return {
    asOf: snap.asOf, asOfDate: snap.asOfDate, spy: snap.spy, sma200: snap.sma200, sma100: snap.sma100, spyDate: snap.spyDate,
    vix: snap.vix, vixDate: snap.vixDate, vix3m: snap.vix3m, vix3mDate: snap.vix3mDate,
    sources: snap.sources, warnings: snap.warnings || [], complete: !!snap.complete,
  };
}

function decisionPayload(proposal, extra) {
  return {
    action: proposal.action,
    reason: proposal.reason,
    gates: proposal.gates,
    snap: proposal.snap,
    expiry: proposal.expiry,
    sigma: proposal.sigma,
    shortK: proposal.shortK,
    longK: proposal.longK,
    width: proposal.width,
    credit: proposal.credit,
    creditSource: proposal.creditSource,
    quotes: proposal.quotes,
    lots: proposal.lots,
    account: extra.account,
    riskPct: extra.riskPct,
    economics: proposal.economics,
    views: proposal.views,
    manual: !!extra.manual,
    ...extra.fields,
  };
}

async function evaluateNow({ manual = false } = {}) {
  const store = await getStore();
  const now = nowDate();
  const week = math.entryFriday(now);
  const existing = await store.getWeek(week);
  const settings = await store.getSettings();
  if (existing) {
    return { logged: false, alreadyLogged: true, week: existing, proposal: null };
  }
  const allowed = manual ? math.fridayBeforeClose(now) : math.inEvalWindow(now);
  let proposal;
  try { proposal = await propose(settings); }
  catch (e) {
    log.error('box.evaluate_failed', { week, error: e.message });
    if (manual) return { logged: false, error: e.message };
    throw e;
  }
  if (!allowed) {
    const et = math.etParts(now);
    const reason = et.weekday === 'Fri' ? 'After the Friday close. Nothing was opened.' : 'Not a Friday session. Preview only, nothing logged.';
    return { logged: false, reason, proposal };
  }
  if (proposal.action === 'unavailable') {
    const err = new Error(proposal.reason || 'Market data incomplete');
    log.error('box.evaluate_incomplete', { week, error: err.message });
    if (manual) return { logged: false, error: err.message, proposal };
    throw err;
  }
  const status = proposal.action === 'open' ? 'open' : 'skip';
  const saved = await store.insertWeek({
    week,
    status,
    reason: proposal.reason,
    payload: decisionPayload(proposal, { account: settings.account, riskPct: settings.riskPct, manual }),
  });
  if (!saved.inserted) return { logged: false, alreadyLogged: true, week: saved.row, proposal };
  await logMl(week, proposal);
  log.info(status === 'open' ? 'box.open' : 'box.skip', { week, reason: proposal.reason, lots: proposal.lots, creditSource: proposal.creditSource });
  return { logged: true, alreadyLogged: false, week: saved.row, proposal };
}

/** Log the Friday decision for the ML table (features + strikes + model credit), traded or not. */
async function logMl(week, proposal) {
  try {
    const snapFull = proposal.__snap;
    if (!snapFull || !Number.isFinite(proposal.shortK)) return;
    const credit = proposal.credit || math.modelCredit(snapFull.spy, proposal.shortK, proposal.longK, snapFull.vix).value;
    const f = math.mlFeatures(snapFull, proposal.strike || { width: proposal.width }, credit);
    if (!f) return;
    await ml.logEvent({ strategy: ML_STRATEGY, key: week, kind: proposal.action === 'open' ? 'trade' : 'skip', date: week, features: f,
      meta: { expiry: proposal.expiry, shortK: proposal.shortK, longK: proposal.longK, credit, gates: proposal.gates && proposal.gates.all } });
  } catch (e) { log.error('box.ml_log_failed', { week, error: e.message }); }
}

/** Label ML rows whose expiry has passed with the v2 rule outcome, then retrain the shadow model once a day. */
async function mlMaintenance(snap) {
  const store = await getStore();
  let labeled = 0;
  for (const e of await ml.unlabeled(ML_STRATEGY)) {
    const meta = e.meta || {};
    if (!meta.expiry || !snap || !snap.bars) continue;
    const out = math.ruleOutcome({ week: e.event_date, expiry: meta.expiry, shortK: meta.shortK, longK: meta.longK, credit: meta.credit }, snap.bars, snap.vixBars);
    if (!out) continue;
    await ml.setLabel(ML_STRATEGY, e.key, out.win, out.r);
    labeled += 1;
  }
  const res = await ml.maybeTrain(ML_STRATEGY, math.ML_FEATURES, seedRows(), (k) => store.getMeta(k), (k, v) => store.setMeta(k, v));
  return { labeled, trained: !!res.trained };
}

/** v2 early exit for open spreads: a completed close under the short strike before expiry. */
async function earlyExits(snap) {
  const store = await getStore();
  const closed = [];
  if (!snap || !snap.bars) return closed;
  for (const row of (await store.listWeeks()).filter((w) => w.status === 'open')) {
    const p = row.payload || {};
    if (!p.expiry || !Number.isFinite(p.shortK)) continue;
    const bar = math.earlyExitBar(snap.bars, { week: row.week, expiry: p.expiry, shortK: p.shortK });
    if (!bar) continue;
    const vixBar = (snap.vixBars || []).filter((b) => b.date <= bar.date).pop();
    const sessionsLeft = Math.max(1, snap.bars.filter((b) => b.date > bar.date && b.date <= p.expiry).length || Math.round(math.daysBetween(bar.date, p.expiry) * 5 / 7));
    const debit = math.modelMarkDebit(bar.close, vixBar ? vixBar.close : snap.vix, p.shortK, p.longK, sessionsLeft / 252);
    const res = math.earlyExitPnl({ credit: p.credit, debit, n: p.lots });
    const payload = { ...p, settle: { ...res, spot: bar.close, early: true, exitDate: bar.date, debitSource: 'model', settledAt: nowDate().toISOString() } };
    const updated = await store.updateOpen(row.week, 'closed', 'Early exit: SPY ' + bar.close.toFixed(2) + ' closed under the ' + p.shortK + ' short strike on ' + bar.date, payload);
    if (updated.changes > 0) { closed.push(updated.row); log.info('box.early_exit', { week: row.week, date: bar.date, pnl: res.pnl }); }
  }
  return closed;
}

async function settleDue() {
  const store = await getStore();
  const now = nowDate();
  const et = math.etParts(now);
  const settled = [];
  const errors = [];
  let snapNow = null;
  try { snapNow = await snapshot(); }
  catch (e) { errors.push('snapshot: ' + e.message); }
  if (snapNow) {
    try { settled.push(...await earlyExits(snapNow)); }
    catch (e) { errors.push('early exit: ' + e.message); log.error('box.early_exit_failed', { error: e.message }); }
    try { await mlMaintenance(snapNow); }
    catch (e) { log.error('box.ml_failed', { error: e.message }); }
  }
  const weeks = await store.listWeeks();
  const open = weeks.filter((w) => w.status === 'open');
  for (const row of open) {
    const expiry = row.payload && row.payload.expiry;
    if (!expiry) continue;
    const due = et.ymd > expiry || (et.ymd === expiry && et.minutes >= math.EVAL_END_MIN);
    if (!due) continue;
    let spot;
    try { spot = await settleSpot(expiry, snapNow); }
    catch (e) {
      log.error('box.settle_no_close', { week: row.week, expiry, error: e.message });
      errors.push(row.week + ': ' + e.message);
      continue;
    }
    if (!Number.isFinite(spot)) {
      log.error('box.settle_no_close', { week: row.week, expiry });
      errors.push('SPY close for ' + expiry + ' is unavailable; settlement will retry');
      continue;
    }
    const pnl = math.settlementPnl({
      shortK: row.payload.shortK, width: row.payload.width, credit: row.payload.credit, spot, n: row.payload.lots,
    });
    const payload = { ...row.payload, settle: { ...pnl, settledAt: now.toISOString() } };
    const updated = await store.updateOpen(row.week, 'closed', null, payload);
    if (updated.changes > 0) {
      log.info('box.settle', { week: row.week, expiry, spot, pnl: pnl.pnl });
      settled.push(updated.row);
    }
  }
  return { settled, errors };
}

async function markMissed() {
  const store = await getStore();
  const now = nowDate();
  const fri = math.closedFriday(now);
  if (!fri) return null;
  const existing = await store.getWeek(fri);
  if (existing) return null;
  const saved = await store.insertWeek({
    week: fri,
    status: 'skip',
    reason: 'Friday window passed with no logged decision',
    payload: { action: 'skip', reason: 'Friday window passed with no logged decision', missed: true },
  });
  if (saved.inserted) log.warn('box.window_missed', { week: fri });
  return saved.inserted ? saved.row : null;
}

async function catchUp({ reason = 'catchup' } = {}) {
  const settlement = await settleDue();
  const settled = settlement.settled;
  let evaluation = null;
  let evalError = null;
  if (math.inEvalWindow(nowDate())) {
    try { evaluation = await evaluateNow({ manual: false }); }
    catch (e) { evalError = e.message; log.error('box.catchup_eval_failed', { reason, error: e.message }); }
  }
  const missed = evalError ? null : await markMissed();
  const settleError = settlement.errors.length ? settlement.errors.join('; ') : null;
  if (evalError || settleError) {
    const err = new Error([evalError, settleError].filter(Boolean).join('; '));
    err.partial = { settled, evaluation, missed, reason };
    throw err;
  }
  return { settled, evaluation, missed, reason };
}

function healthUrl() {
  return process.env.BOX_HEALTH_URL || HEALTH_URL_DEFAULT;
}

async function defaultPing() {
  const url = healthUrl();
  if (!url) return { ok: true, status: 200, ms: 0, inProcess: true };
  const t0 = Date.now();
  let last = 'no attempt';
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(100000), headers: { 'User-Agent': 'QuantSignal-box-heartbeat' } });
      if (r.ok) return { ok: true, status: r.status, ms: Date.now() - t0 };
      last = 'HTTP ' + r.status;
    } catch (e) { last = e.name === 'TimeoutError' ? 'timeout' : e.message; }
    if (i === 0) await new Promise((r) => setTimeout(r, 3000));
  }
  log.error('box.health_ping_failed', { error: last });
  return { ok: false, error: last, ms: Date.now() - t0 };
}

function restartConfigured() {
  return !!(process.env.RENDER_DEPLOY_HOOK_URL || (process.env.RENDER_API_KEY && process.env.RENDER_SERVICE_ID));
}

async function triggerRestart() {
  if (deps.restart) return deps.restart();
  const hook = process.env.RENDER_DEPLOY_HOOK_URL;
  if (hook) {
    let r = await fetch(hook, { method: 'POST', signal: AbortSignal.timeout(20000) });
    if (r.status === 405) r = await fetch(hook, { method: 'GET', signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('deploy hook HTTP ' + r.status);
    return { triggered: true, via: 'deploy-hook' };
  }
  const id = process.env.RENDER_SERVICE_ID;
  const r = await fetch('https://api.render.com/v1/services/' + encodeURIComponent(id) + '/restart', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + process.env.RENDER_API_KEY, Accept: 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error('render restart HTTP ' + r.status);
  return { triggered: true, via: 'render-api' };
}

async function sendAlert(text) {
  const jobs = [];
  const url = process.env.BOX_ALERT_WEBHOOK_URL;
  if (url) {
    jobs.push(fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }), signal: AbortSignal.timeout(15000),
    }).then((r) => { if (!r.ok) throw new Error('webhook HTTP ' + r.status); }));
  }
  const token = process.env.BOX_TELEGRAM_BOT_TOKEN;
  const chat = process.env.BOX_TELEGRAM_CHAT_ID;
  if (token && chat) {
    jobs.push(fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text }), signal: AbortSignal.timeout(15000),
    }).then((r) => { if (!r.ok) throw new Error('telegram HTTP ' + r.status); }));
  }
  if (!jobs.length) return;
  const results = await Promise.allSettled(jobs);
  for (const r of results) if (r.status === 'rejected') log.error('box.alert_failed', { error: r.reason && r.reason.message });
}

async function runHeartbeat({ owner = 'manual' } = {}) {
  const store = await getStore();
  const locked = await store.acquireLock(owner, LOCK_TTL_MS);
  if (!locked) {
    log.info('box.heartbeat_skip', { owner, reason: 'lock held' });
    return { skipped: true, code: 0 };
  }
  const now = Date.now();
  let dbOk = false, dbError = null;
  try { await store.ping(); dbOk = true; }
  catch (e) { dbError = e.message; log.error('box.db_unavailable', { owner, error: e.message }); }

  const ping = deps.ping || defaultPing;
  const health = await ping();
  let catchup = null, catchupError = null;
  if (dbOk) {
    try { catchup = await catchUp({ reason: 'heartbeat:' + owner }); }
    catch (e) {
      catchupError = e.message;
      catchup = e.partial || null;
      log.error('box.catchup_failed', { owner, error: e.message });
    }
  }
  const recent = dbOk ? await store.recentHeartbeats(10) : [];
  const prev = recent[0];
  const staleGap = !!(prev && now - Number(prev.ts) > 10 * 60 * 1000);
  const fails = math.consecutiveHealthFails(recent, health.ok);
  const lastRestart = dbOk ? await store.getMeta('last_restart') : null;
  const decision = math.shouldRestart({
    consecutiveFails: fails,
    lastRestartAt: lastRestart && lastRestart.at,
    now,
    threshold: Number(process.env.BOX_HEALTH_FAILS || 3),
    cooldownMs: Number(process.env.BOX_RESTART_COOLDOWN_MS || 30 * 60 * 1000),
    configured: restartConfigured() || !!deps.restart,
  });
  let restart = { triggered: false, reason: decision.reason };
  if (decision.trigger) {
    try {
      restart = { ...(await triggerRestart()), triggered: true };
      if (dbOk) await store.setMeta('last_restart', { at: now, via: restart.via || 'injected' });
      log.error('box.restart_triggered', { owner, fails, via: restart.via || 'injected' });
    } catch (e) {
      restart = { triggered: false, error: e.message, reason: 'restart-failed' };
      log.error('box.restart_failed', { owner, error: e.message });
    }
  } else if (fails >= Number(process.env.BOX_HEALTH_FAILS || 3) && decision.reason === 'unconfigured') {
    log.error('box.restart_unconfigured', { owner, fails, error: 'Web /health failed repeatedly. Set RENDER_DEPLOY_HOOK_URL or RENDER_API_KEY and RENDER_SERVICE_ID.' });
  }

  const error = [dbError, health.ok ? null : (health.error || 'health failed'), catchupError, restart.error].filter(Boolean).join('; ') || null;
  const ok = dbOk && !catchupError;
  if (dbOk) {
    await store.addHeartbeat({
      ts: now, owner, ok, healthOk: health.ok, healthMs: health.ms, dbOk, staleGap,
      restartTriggered: !!restart.triggered, error, detail: {
        settled: catchup && catchup.settled ? catchup.settled.length : 0,
        evaluated: !!(catchup && catchup.evaluation && catchup.evaluation.logged),
        missed: !!(catchup && catchup.missed),
        healthStatus: health.status || null,
      },
    });
    const sig = ok && health.ok ? 'ok' : 'bad';
    const prevSig = await store.getMeta('alert_state');
    const changed = (prevSig && prevSig.sig !== sig) || (!prevSig && sig === 'bad') || restart.triggered;
    if (changed) {
      const text = restart.triggered
        ? 'QuantSignal Contango Shield: web /health failed ' + fails + ' times. A Render restart was requested.'
        : (sig === 'bad'
          ? 'QuantSignal Contango Shield heartbeat is degraded: ' + (error || 'check the Contango Shield page')
          : 'QuantSignal Contango Shield heartbeat recovered.');
      await sendAlert(text);
      await store.setMeta('alert_state', { sig, at: now });
    }
    if (error) await store.setMeta('last_error', { at: now, message: error });
    else await store.setMeta('last_error', null);
  }
  log.info('box.heartbeat', { owner, ok, healthOk: health.ok, dbOk, staleGap, fails, restart: restart.triggered });
  const code = dbOk && health.ok && !catchupError ? 0 : 1;
  return { skipped: false, code, ok, healthOk: health.ok, dbOk, staleGap, fails, restart, error };
}

function heartbeatView(last, recent, lastError) {
  const now = Date.now();
  let storedFails = 0;
  for (const row of recent || []) {
    const ok = row.health_ok !== 0 && row.health_ok !== false;
    if (ok) break;
    storedFails += 1;
  }
  const level = math.heartbeatLevel(last, now, { consecutiveHealthFails: storedFails });
  return {
    level,
    lastAt: last ? new Date(Number(last.ts)).toISOString() : null,
    ageMs: last ? now - Number(last.ts) : null,
    owner: last ? last.owner : null,
    healthOk: last ? last.health_ok !== 0 && last.health_ok !== false : null,
    dbOk: last ? last.db_ok !== 0 && last.db_ok !== false : null,
    staleGap: last ? !!last.stale_gap : null,
    restartTriggered: last ? last.restart_triggered === 1 || last.restart_triggered === true : false,
    error: (last && last.error) || (lastError && lastError.message) || null,
    lastError,
    consecutiveHealthFails: storedFails,
  };
}

async function markToMarket(open, proposal) {
  if (!open || !open.payload || !proposal || !proposal.snap) return null;
  const p = open.payload;
  const snap = proposal.snap;
  let debit = null, source = null;
  const sameSpread = proposal.expiry === p.expiry && proposal.shortK === p.shortK && proposal.longK === p.longK;
  const mids = (q) => q && q.short && q.long && q.short.mid > 0 && q.long.mid > 0 && q.source !== 'model';
  if (sameSpread && mids(proposal.quotes)) {
    debit = proposal.quotes.short.mid - proposal.quotes.long.mid;
    source = 'chain-mid';
  } else if (snap.complete && p.expiry && p.shortK && p.longK) {
    try {
      const cred = await creditFor(snap, { shortK: p.shortK, longK: p.longK }, p.expiry);
      if (mids(cred)) { debit = cred.short.mid - cred.long.mid; source = 'chain-mid'; }
    } catch (e) { log.warn('box.mark_quote_failed', { week: open.week, error: e.message }); }
  }
  if (debit == null && snap.complete) {
    const ms = Date.parse(p.expiry + 'T21:00:00Z') - Date.now();
    const yearFrac = Math.max(ms / (365.25 * 86400000), 1 / 252 / 4);
    debit = math.modelMarkDebit(snap.spy, snap.vix, p.shortK, p.longK, yearFrac);
    source = 'model';
  }
  if (debit == null) return { error: 'No mark' };
  const gross = (p.credit - debit) * 100 * (p.lots || 0);
  return { debit, source, unrealized: gross - math.commissionFor(p.lots || 0), spot: snap.spy, asOf: snap.asOf };
}

async function dashboard({ fresh = false } = {}) {
  const store = await getStore();
  const settings = await store.getSettings();
  const weeks = await store.listWeeks();
  const last = await store.lastHeartbeat();
  const recent = await store.recentHeartbeats(12);
  const lastError = await store.getMeta('last_error');
  let live = liveCache && liveCache.data;
  if (fresh || !liveCache || Date.now() - liveCache.at > 45000) {
    try {
      live = await propose(settings);
      liveCache = { at: Date.now(), data: live };
    } catch (e) {
      log.error('box.dashboard_live_failed', { error: e.message });
      live = { error: e.message, gates: null };
      liveCache = { at: Date.now(), data: live };
    }
  }
  const open = weeks.find((w) => w.status === 'open') || null;
  let mtm = null;
  if (open && live && !live.error) {
    try { mtm = await markToMarket(open, live); }
    catch (e) { mtm = { error: e.message }; }
  }
  const nextSettle = open && open.payload && open.payload.expiry ? open.payload.expiry + ' 16:00 ET' : null;
  return {
    name: 'Contango Shield',
    paperOnly: true,
    riskNote: math.RISK_NOTE,
    scheduler: SCHEDULER,
    durable: store.durable(),
    backend: store.backend(),
    settings,
    gates: live && live.gates,
    proposal: live && live.error ? { error: live.error } : live,
    open,
    mtm,
    weeks,
    stats: math.paperStats(weeks),
    backtest: backtest.load(),
    rules: math.RULES,
    ml: await mlView(live),
    heartbeat: heartbeatView(last, recent, lastError),
    nextEvaluation: math.nextEvaluation(nowDate()),
    nextSettlement: nextSettle,
    serverTime: new Date().toISOString(),
  };
}

async function mlView(live) {
  try {
    const sum = await ml.summary(ML_STRATEGY);
    let score = null;
    if (live && live.__snap && Number.isFinite(live.shortK)) {
      const model = await ml.loadModel(ML_STRATEGY);
      const credit = live.credit || math.modelCredit(live.__snap.spy, live.shortK, live.longK, live.__snap.vix).value;
      score = ml.score(model, math.mlFeatures(live.__snap, { width: live.width }, credit));
    }
    return { ...sum, currentScore: score };
  } catch (e) { return { error: e.message }; }
}

async function liveBoard() {
  const now = nowDate();
  const q = await market.loadLiveQuotes(now);
  const gates = math.gates({ spy: q.spy, sma200: q.sma200, sma100: q.sma100, vix: q.vix, vix3m: q.vix3m });
  const strikes = Number.isFinite(q.spy) && Number.isFinite(q.vix) ? math.strikes(q.spy, q.vix) : null;
  const session = math.marketSession(now);
  const store = await getStore();
  const open = (await store.listWeeks()).find((w) => w.status === 'open') || null;
  let position = null;
  if (open && open.payload && Number.isFinite(q.spy) && Number.isFinite(open.payload.shortK)) {
    const p = open.payload;
    const distance = q.spy - p.shortK;
    const yearFrac = Math.max((Date.parse(p.expiry + 'T21:00:00Z') - now.getTime()) / (365.25 * 864e5), 1 / 252 / 4);
    const spreadValue = Number.isFinite(q.vix) ? math.modelMarkDebit(q.spy, q.vix, p.shortK, p.longK, yearFrac) : null;
    const unrealized = spreadValue == null ? null : (p.credit - spreadValue) * 100 * (p.lots || 0) - math.commissionFor(p.lots || 0);
    position = { week: open.week, shortK: p.shortK, longK: p.longK, lots: p.lots, distance, distancePct: distance / p.shortK * 100, spreadValue, unrealized, source: 'model',
      advice: math.earlyExitAdvice({ spy: q.spy, shortK: p.shortK, expiry: p.expiry, now }) };
  }
  const ageMs = q.asOf ? Date.now() - Date.parse(q.asOf) : null;
  return {
    monitoringOnly: true,
    market: session,
    pollMs: session === 'closed' || q.yahooBackoff ? 30000 : 2000,
    stale: !!q.stale || q.spySource === 'yahoo',
    staleSec: ageMs != null ? Math.max(0, Math.round(ageMs / 1000)) : null,
    spy: q.spy, spySource: q.spySource || null,
    vix: q.vix, vix3m: q.vix3m, vixNote: 'VIX and VIX3M may be delayed',
    sma200: q.sma200, sma100: q.sma100,
    gates, strikes, position,
    asOf: q.asOf,
  };
}

async function saveSettings(body) {
  const account = Number(body && body.account);
  const riskPercent = Number(body && (body.riskPercent != null ? body.riskPercent : body.riskPct));
  if (!(account >= 1000) || account > 1e9) { const e = new Error('Account must be between 1,000 and 1,000,000,000'); e.status = 400; throw e; }
  if (!(riskPercent > 0) || riskPercent > 20) { const e = new Error('Risk percent must be between 0 and 20'); e.status = 400; throw e; }
  const store = await getStore();
  const saved = await store.saveSettings(account, riskPercent / 100);
  liveCache = null;
  log.info('box.settings', { account: saved.account, riskPct: saved.riskPct });
  return { ...saved, riskPercent: saved.riskPct * 100 };
}

let healthCache = { at: 0, data: null };
async function publicBoxHealth() {
  if (!deps.store && healthCache.data && Date.now() - healthCache.at < 10000) return healthCache.data;
  try {
    const store = await getStore();
    const last = await store.lastHeartbeat();
    const recent = await store.recentHeartbeats(6);
    const view = heartbeatView(last, recent, null);
    const data = { name: 'Contango Shield', paper: true, durable: store.durable(), backend: store.backend(), level: view.level, lastHeartbeatAt: view.lastAt, lastError: view.error };
    healthCache = { at: Date.now(), data };
    return data;
  } catch (e) {
    return { name: 'Contango Shield', paper: true, durable: false, level: 'red', error: e.message };
  }
}

/** Cheap summary for the Overview card. */
async function summaryLite() {
  const store = await getStore();
  const weeks = await store.listWeeks();
  const open = weeks.find((w) => w.status === 'open') || null;
  let live = null;
  try { live = await liveBoard(); } catch { /* quotes unavailable */ }
  const health = await publicBoxHealth();
  const bt = backtest.load();
  const g = live && live.gates;
  // the trade the rules would place this Friday, from live quotes
  let order = null;
  if (live && live.strikes && Number.isFinite(live.spy) && Number.isFinite(live.vix)) {
    // after this Friday's close (or on the weekend) the next trade is the following Friday
    const et = math.etParts(nowDate());
    let week = math.entryFriday(nowDate());
    if (et.ymd > week || (et.ymd === week && et.minutes >= 16 * 60)) week = math.addDays(week, 7);
    const expiry = math.expiryFor(week);
    const { shortK, longK, width } = live.strikes;
    const credit = math.modelCredit(live.spy, shortK, longK, live.vix).value;
    const settings = await store.getSettings();
    const n = math.lots(settings.account, settings.riskPct, width, credit);
    order = {
      week, expiry, spy: live.spy, vix: live.vix, creditModel: credit, lots: n, account: settings.account, riskPct: settings.riskPct,
      maxLoss: (width - credit) * 100 * n, maxProfit: credit * 100 * n, breakeven: shortK - credit,
      legs: [
        { action: 'SELL', type: 'PUT', strike: shortK, expiry, qty: n, symbol: math.occSymbol('SPY', expiry, 'P', shortK) },
        { action: 'BUY', type: 'PUT', strike: longK, expiry, qty: n, symbol: math.occSymbol('SPY', expiry, 'P', longK) },
      ],
      placeAt: `Friday ${week}, 3:25–4:00 PM ET (1:55–2:30 AM IST Saturday), only if every rule is ✓`,
      exitPlan: `Early exit: buy back both legs at the close of any day before ${expiry} when SPY closes below ${shortK}. Otherwise let it expire.`,
    };
  }
  return {
    rules: g ? g.rows.map((r) => ({ label: r.label, pass: !!r.pass, detail: r.detail })) : [],
    order,
    exitRule: math.RULES.earlyExit,
    openPosition: open ? { week: open.week, ...open.payload,
      advice: live && live.position ? live.position.advice : math.earlyExitAdvice({ spy: live && live.spy, shortK: open.payload.shortK, expiry: open.payload.expiry, now: nowDate() }),
      legs: [
      { action: 'SOLD', type: 'PUT', strike: open.payload.shortK, symbol: math.occSymbol('SPY', open.payload.expiry, 'P', open.payload.shortK) },
      { action: 'BOUGHT', type: 'PUT', strike: open.payload.longK, symbol: math.occSymbol('SPY', open.payload.expiry, 'P', open.payload.longK) }] } : null,
    id: 'contango-shield', name: 'Contango Shield', href: '/contango-shield', kind: 'SPY weekly put spread', status: 'paper',
    state: open ? 'IN TRADE' : g && g.all ? 'ON' : g ? 'OFF' : 'UNKNOWN',
    stateDetail: open ? `${open.payload.shortK}/${open.payload.longK} put spread, expires ${open.payload.expiry}`
      : g ? g.rows.map((r) => `${r.label}: ${r.state}`).join(' · ') : 'Waiting for quotes',
    lastRunAt: health.lastHeartbeatAt || null, level: health.level, lastError: health.lastError || null,
    paper: math.paperStats(weeks),
    backtest: { winRate: bt.v2.winRate, profitFactor: bt.v2.profitFactor, maxDdPct: bt.v2.maxDdPct, trades: bt.v2.trades },
  };
}

/** Plain node:http handler. Returns true when the path belongs to Contango Shield. */
async function handle(req, res, url, body) {
  const m = url.pathname.match(/^\/api\/(contango-shield|box)(\/[a-z]+)?$/);
  if (!m) return false;
  const sub = m[2] || '';
  try {
    let out;
    if (req.method === 'GET' && sub === '/live') out = await liveBoard();
    else if (req.method === 'GET' && sub === '') out = await dashboard({ fresh: url.searchParams.get('fresh') === '1' });
    else if (req.method === 'POST' && sub === '/evaluate') out = await evaluateNow({ manual: true });
    else if (req.method === 'POST' && sub === '/settings') out = await saveSettings(body || {});
    else { const e = new Error('Not found'); e.status = 404; throw e; }
    send(res, 200, out);
  } catch (e) {
    if (!e.status) log.error('box.http', { path: url.pathname, error: e.message });
    send(res, e.status || 500, { error: plainError(e) });
  }
  return true;
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

module.exports = {
  handle, catchUp, evaluateNow, runHeartbeat, dashboard, publicBoxHealth, saveSettings, summaryLite,
  setDepsForTest, closeStore, getStore, SCHEDULER,
};
