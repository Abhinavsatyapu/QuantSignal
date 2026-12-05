'use strict';
// Shared ML log + shadow model for Contango Shield and Pullback-Squeeze.
// Every decision candidate is stored with its features; once its outcome is known the row is labeled.
// A logistic regression is retrained once a day on the backtest seed plus every labeled live row.
// The model is SHADOW ONLY: it scores candidates on the page but never changes a paper trade, until its
// out-of-sample record beats the rules (see promotion rule in summary()).

const fs = require('fs');
const path = require('path');
const log = require('./log');

const SQLITE = `
CREATE TABLE IF NOT EXISTS strategy_ml_events (
  strategy TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, event_date TEXT NOT NULL,
  features TEXT NOT NULL, meta TEXT, label INTEGER, outcome REAL, labeled_at INTEGER, created_at INTEGER NOT NULL,
  PRIMARY KEY (strategy, key));
CREATE TABLE IF NOT EXISTS strategy_ml_models (
  strategy TEXT PRIMARY KEY, model TEXT NOT NULL, trained_at INTEGER NOT NULL);`;
const PG = [
  `CREATE TABLE IF NOT EXISTS strategy_ml_events (
    strategy TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, event_date TEXT NOT NULL,
    features TEXT NOT NULL, meta TEXT, label INTEGER, outcome DOUBLE PRECISION, labeled_at BIGINT, created_at BIGINT NOT NULL,
    PRIMARY KEY (strategy, key))`,
  `CREATE TABLE IF NOT EXISTS strategy_ml_models (strategy TEXT PRIMARY KEY, model TEXT NOT NULL, trained_at BIGINT NOT NULL)`,
];

let ioPromise = null;
let injected = null;

function setIoForTest(io) { injected = io; ioPromise = null; }

function getIo() {
  if (injected) return Promise.resolve(injected);
  if (!ioPromise) {
    const { sqliteIo, pgIo, makePool } = require('./box-store');
    ioPromise = (async () => {
      if (process.env.DATABASE_URL) {
        const pool = makePool();
        for (const s of PG) await pool.query(s);
        return pgIo(pool);
      }
      const db = require('./db').db;
      db.exec(SQLITE);
      return sqliteIo(db, '');
    })().catch((e) => { ioPromise = null; throw e; });
  }
  return ioPromise;
}

async function ensureTables(io) {
  if (io.__mlReady) return;
  if (io.exec) io.exec(SQLITE);
  io.__mlReady = true;
}

/** Insert once per (strategy, key). Re-logging the same key keeps the first features. */
async function logEvent({ strategy, key, kind, date, features, meta }) {
  const io = await getIo(); await ensureTables(io);
  const r = await io.run(`INSERT INTO strategy_ml_events(strategy, key, kind, event_date, features, meta, created_at)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(strategy, key) DO NOTHING`,
  [strategy, key, kind, date, JSON.stringify(features), JSON.stringify(meta || {}), Date.now()]);
  return r.changes > 0;
}

async function setLabel(strategy, key, label, outcome) {
  const io = await getIo(); await ensureTables(io);
  return io.run('UPDATE strategy_ml_events SET label=?, outcome=?, labeled_at=? WHERE strategy=? AND key=? AND label IS NULL',
    [label ? 1 : 0, Number.isFinite(outcome) ? outcome : null, Date.now(), strategy, key]);
}

async function unlabeled(strategy, limit = 2000) {
  const io = await getIo(); await ensureTables(io);
  const rows = await io.all('SELECT * FROM strategy_ml_events WHERE strategy=? AND label IS NULL ORDER BY event_date LIMIT ?', [strategy, limit]);
  return rows.map(parse);
}

async function events(strategy, { labeledOnly = false, limit = 100000 } = {}) {
  const io = await getIo(); await ensureTables(io);
  const rows = await io.all(`SELECT * FROM strategy_ml_events WHERE strategy=? ${labeledOnly ? 'AND label IS NOT NULL' : ''} ORDER BY event_date LIMIT ?`, [strategy, limit]);
  return rows.map(parse);
}

async function counts(strategy) {
  const io = await getIo(); await ensureTables(io);
  const r = await io.get(`SELECT COUNT(*) AS n, SUM(CASE WHEN label IS NOT NULL THEN 1 ELSE 0 END) AS labeled,
    MIN(event_date) AS first, MAX(event_date) AS last FROM strategy_ml_events WHERE strategy=?`, [strategy]);
  return { logged: Number(r && r.n) || 0, labeled: Number(r && r.labeled) || 0, first: r && r.first, last: r && r.last };
}

function parse(row) {
  const o = { ...row };
  for (const k of ['features', 'meta']) if (typeof o[k] === 'string') { try { o[k] = JSON.parse(o[k]); } catch { /* raw */ } }
  if (o.label != null) o.label = Number(o.label);
  if (o.outcome != null) o.outcome = Number(o.outcome);
  return o;
}

// ---------- logistic regression (standardized inputs, L2, batch gradient descent) ----------

function fitLogistic(X, y, { l2 = 1e-3, iters = 400, lr = 0.5 } = {}) {
  const n = X.length, d = X[0].length;
  const mu = new Array(d).fill(0), sd = new Array(d).fill(0);
  for (const r of X) r.forEach((v, j) => { mu[j] += v / n; });
  for (const r of X) r.forEach((v, j) => { sd[j] += (v - mu[j]) ** 2 / n; });
  for (let j = 0; j < d; j++) sd[j] = Math.sqrt(sd[j]) || 1;
  const Z = X.map((r) => r.map((v, j) => (v - mu[j]) / sd[j]));
  const w = new Array(d).fill(0);
  const base = y.reduce((s, v) => s + v, 0) / n;
  let b = Math.log(Math.max(base, 1e-6) / Math.max(1 - base, 1e-6));
  for (let it = 0; it < iters; it++) {
    const gw = new Array(d).fill(0); let gb = 0;
    for (let i = 0; i < n; i++) {
      let z = b; for (let j = 0; j < d; j++) z += w[j] * Z[i][j];
      const e = 1 / (1 + Math.exp(-z)) - y[i];
      gb += e; for (let j = 0; j < d; j++) gw[j] += e * Z[i][j];
    }
    b -= lr * gb / n;
    for (let j = 0; j < d; j++) w[j] -= lr * (gw[j] / n + l2 * w[j]);
  }
  return { w, b, mu, sd };
}

function predict(model, x) {
  if (!model) return null;
  let z = model.b;
  for (let j = 0; j < model.w.length; j++) z += model.w[j] * ((x[j] - model.mu[j]) / model.sd[j]);
  return 1 / (1 + Math.exp(-z));
}

function auc(p, y) {
  const pos = [], neg = [];
  p.forEach((v, i) => (y[i] ? pos : neg).push(v));
  if (!pos.length || !neg.length) return null;
  const all = p.map((v, i) => [v, y[i]]).sort((a, b) => a[0] - b[0]);
  let rankSum = 0;
  all.forEach(([, lab], i) => { if (lab) rankSum += i + 1; });
  return (rankSum - pos.length * (pos.length + 1) / 2) / (pos.length * neg.length);
}

/** Read a seed CSV shipped with the image (backtest history), map to {date, x, y, outcome}. */
function readSeed(file, featureNames, dateCol, labelCol = 'win', outcomeCol) {
  const p = path.join(__dirname, '..', 'data', file);
  if (!fs.existsSync(p)) return [];
  const lines = fs.readFileSync(p, 'utf8').trim().split(/\r?\n/);
  const head = lines[0].split(',');
  const idx = (k) => head.indexOf(k);
  return lines.slice(1).map((l) => {
    const c = l.split(',');
    const x = featureNames.map((k) => Number(c[idx(k)]));
    return { date: c[idx(dateCol)], x, y: Number(c[idx(labelCol)]) ? 1 : 0, outcome: outcomeCol ? Number(c[idx(outcomeCol)]) : null, source: 'backtest' };
  }).filter((r) => r.x.every(Number.isFinite));
}

/**
 * Train on seed + labeled live rows. Walk-forward check: fit on the oldest 75% by date, score the newest 25%.
 * Then refit on everything and store the model with its out-of-sample metrics.
 */
async function train(strategy, featureNames, seedRows, { minRows = 200 } = {}) {
  const live = (await events(strategy, { labeledOnly: true })).map((e) => ({
    date: e.event_date, x: featureNames.map((k) => Number(e.features[k])), y: e.label, outcome: e.outcome, source: 'live',
  })).filter((r) => r.x.every(Number.isFinite));
  const rows = [...seedRows, ...live].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  if (rows.length < minRows) return { trained: false, reason: `Need ${minRows} labeled rows, have ${rows.length}` };
  const cut = Math.floor(rows.length * 0.75);
  const tr = rows.slice(0, cut), te = rows.slice(cut);
  const m0 = fitLogistic(tr.map((r) => r.x), tr.map((r) => r.y));
  const p = te.map((r) => predict(m0, r.x));
  const yt = te.map((r) => r.y);
  const base = yt.reduce((s, v) => s + v, 0) / yt.length;
  const acc = p.reduce((s, v, i) => s + ((v >= 0.5 ? 1 : 0) === yt[i] ? 1 : 0), 0) / p.length;
  // does the top half by score do better than the bottom half on the outcome?
  const ranked = te.map((r, i) => ({ p: p[i], o: Number.isFinite(r.outcome) ? r.outcome : (r.y ? 1 : -1) })).sort((a, b) => b.p - a.p);
  const h = Math.floor(ranked.length / 2);
  const mean = (a) => a.reduce((s, v) => s + v.o, 0) / (a.length || 1);
  const model = fitLogistic(rows.map((r) => r.x), rows.map((r) => r.y));
  const out = {
    strategy, features: featureNames, ...model, trainedAt: Date.now(),
    rows: rows.length, liveRows: live.length, seedRows: seedRows.length,
    test: { from: te[0].date, to: te[te.length - 1].date, n: te.length, auc: auc(p, yt), accuracy: acc, baseRate: base,
      topHalfOutcome: mean(ranked.slice(0, h)), bottomHalfOutcome: mean(ranked.slice(h)) },
  };
  const io = await getIo(); await ensureTables(io);
  await io.run(`INSERT INTO strategy_ml_models(strategy, model, trained_at) VALUES(?,?,?)
    ON CONFLICT(strategy) DO UPDATE SET model=excluded.model, trained_at=excluded.trained_at`, [strategy, JSON.stringify(out), out.trainedAt]);
  log.info('ml.trained', { strategy, rows: out.rows, live: out.liveRows, auc: out.test.auc });
  return { trained: true, model: out };
}

async function loadModel(strategy) {
  const io = await getIo(); await ensureTables(io);
  const r = await io.get('SELECT model FROM strategy_ml_models WHERE strategy=?', [strategy]);
  if (!r) return null;
  try { return typeof r.model === 'string' ? JSON.parse(r.model) : r.model; } catch { return null; }
}

function score(model, features) {
  if (!model || !features) return null;
  const x = model.features.map((k) => Number(features[k]));
  if (!x.every(Number.isFinite)) return null;
  return predict(model, x);
}

/** Retrain at most once per calendar day (UTC). */
async function maybeTrain(strategy, featureNames, seedRows, metaGet, metaSet) {
  const today = new Date().toISOString().slice(0, 10);
  const last = await metaGet('ml_trained_day');
  if (last && last.day === today) return { trained: false, reason: 'already trained today' };
  const res = await train(strategy, featureNames, seedRows);
  await metaSet('ml_trained_day', { day: today, ok: !!res.trained, reason: res.reason || null });
  return res;
}

async function summary(strategy) {
  const [c, model] = await Promise.all([counts(strategy), loadModel(strategy)]);
  return {
    mode: 'shadow',
    note: 'Shadow only. The model scores every candidate and is retrained daily on the backtest history plus every labeled paper row. It never changes a paper trade. It becomes eligible to filter trades only after 100 live labeled rows where its top-half picks beat its bottom half.',
    logged: c.logged, labeled: c.labeled, first: c.first, last: c.last,
    model: model ? {
      trainedAt: new Date(model.trainedAt).toISOString(), rows: model.rows, liveRows: model.liveRows, seedRows: model.seedRows,
      test: model.test, weights: Object.fromEntries(model.features.map((k, j) => [k, Number(model.w[j].toFixed(3))])),
    } : null,
    eligible: !!(model && model.liveRows >= 100 && model.test && model.test.topHalfOutcome > model.test.bottomHalfOutcome),
  };
}

module.exports = {
  setIoForTest, logEvent, setLabel, unlabeled, events, counts, fitLogistic, predict, auc, readSeed, train, loadModel,
  score, maybeTrain, summary, SQLITE,
};
