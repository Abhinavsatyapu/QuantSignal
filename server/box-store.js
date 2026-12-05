'use strict';
// Paper book for Contango Shield. Postgres (DATABASE_URL) is the shared durable store the web service and the
// worker/cron both read. Without it, SQLite is used and the status panel says the book is not durable.

const SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS contango_shield_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  account REAL NOT NULL,
  risk_pct REAL NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS contango_shield_weeks (
  week TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  reason TEXT,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS contango_shield_heartbeats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  owner TEXT,
  ok INTEGER NOT NULL,
  health_ok INTEGER,
  health_ms INTEGER,
  db_ok INTEGER NOT NULL,
  stale_gap INTEGER,
  restart_triggered INTEGER,
  error TEXT,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS contango_shield_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);`;

const PG_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS contango_shield_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    account DOUBLE PRECISION NOT NULL,
    risk_pct DOUBLE PRECISION NOT NULL,
    updated_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS contango_shield_weeks (
    week TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    reason TEXT,
    payload TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS contango_shield_heartbeats (
    id BIGSERIAL PRIMARY KEY,
    ts BIGINT NOT NULL,
    owner TEXT,
    ok INTEGER NOT NULL,
    health_ok INTEGER,
    health_ms INTEGER,
    db_ok INTEGER NOT NULL,
    stale_gap INTEGER,
    restart_triggered INTEGER,
    error TEXT,
    detail TEXT)`,
  `CREATE TABLE IF NOT EXISTS contango_shield_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at BIGINT NOT NULL)`,
];

const DEFAULTS = { account: 240000, riskPct: 0.02 };

function toPg(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => '$' + (++i));
}

function parseRow(row) {
  if (!row) return null;
  const out = { ...row };
  for (const k of ['payload', 'detail', 'value']) {
    if (typeof out[k] === 'string') {
      try { out[k] = JSON.parse(out[k]); } catch { /* leave raw */ }
    }
  }
  return out;
}

function createStore(io, info) {
  return {
    backend: () => info.backend,
    durable: () => info.durable,
    close: () => (info.close ? info.close() : Promise.resolve()),
    ping: () => io.get('SELECT 1 AS ok'),
    async getSettings() {
      const row = await io.get('SELECT account, risk_pct, updated_at FROM contango_shield_settings WHERE id=1');
      if (!row) return { ...DEFAULTS, updatedAt: null };
      return { account: row.account, riskPct: row.risk_pct, updatedAt: row.updated_at };
    },
    async saveSettings(account, riskPct) {
      const now = Date.now();
      await io.run(`INSERT INTO contango_shield_settings(id, account, risk_pct, updated_at) VALUES(1,?,?,?)
        ON CONFLICT(id) DO UPDATE SET account=excluded.account, risk_pct=excluded.risk_pct, updated_at=excluded.updated_at`,
      [account, riskPct, now]);
      return { account, riskPct, updatedAt: now };
    },
    async getWeek(week) {
      return parseRow(await io.get('SELECT * FROM contango_shield_weeks WHERE week=?', [week]));
    },
    async insertWeek(row) {
      const now = Date.now();
      const res = await io.run(
        'INSERT INTO contango_shield_weeks(week, status, reason, payload, created_at, updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(week) DO NOTHING',
        [row.week, row.status, row.reason || null, JSON.stringify(row.payload || {}), now, now]);
      const saved = await this.getWeek(row.week);
      return { inserted: res.changes > 0, row: saved };
    },
    async updateOpen(week, status, reason, payload) {
      const res = await io.run(
        'UPDATE contango_shield_weeks SET status=?, reason=?, payload=?, updated_at=? WHERE week=? AND status=\'open\'',
        [status, reason || null, JSON.stringify(payload || {}), Date.now(), week]);
      return { changes: res.changes, row: await this.getWeek(week) };
    },
    async listWeeks() {
      const rows = await io.all('SELECT * FROM contango_shield_weeks ORDER BY week DESC');
      return rows.map(parseRow);
    },
    async addHeartbeat(row) {
      await io.run(
        `INSERT INTO contango_shield_heartbeats(ts, owner, ok, health_ok, health_ms, db_ok, stale_gap, restart_triggered, error, detail)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
        [row.ts, row.owner || null, row.ok ? 1 : 0, row.healthOk ? 1 : 0, row.healthMs ?? null, row.dbOk ? 1 : 0,
          row.staleGap ? 1 : 0, row.restartTriggered ? 1 : 0, row.error || null, JSON.stringify(row.detail || {})]);
      await io.run(`DELETE FROM contango_shield_heartbeats WHERE id NOT IN (SELECT id FROM contango_shield_heartbeats ORDER BY id DESC LIMIT 500)`);
    },
    async recentHeartbeats(n = 12) {
      const rows = await io.all('SELECT * FROM contango_shield_heartbeats ORDER BY id DESC LIMIT ?', [n]);
      return rows.map(parseRow);
    },
    async lastHeartbeat() {
      return parseRow(await io.get('SELECT * FROM contango_shield_heartbeats ORDER BY id DESC LIMIT 1'));
    },
    async getMeta(key) {
      const row = parseRow(await io.get('SELECT value, updated_at FROM contango_shield_meta WHERE key=?', [key]));
      return row ? row.value : null;
    },
    async setMeta(key, value) {
      const now = Date.now();
      await io.run(`INSERT INTO contango_shield_meta(key, value, updated_at) VALUES(?,?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
      [key, JSON.stringify(value), now]);
    },
    async acquireLock(owner, ttlMs) {
      const now = Date.now();
      const cur = await this.getMeta('heartbeat_lock');
      if (cur && cur.until > now && cur.owner !== owner) return false;
      await this.setMeta('heartbeat_lock', { owner, until: now + ttlMs, at: now });
      return true;
    },
  };
}

function sqliteIo(db) {
  db.exec(SQLITE_DDL);
  return {
    get: (sql, params = []) => Promise.resolve(db.prepare(sql).get(...params) || null),
    all: (sql, params = []) => Promise.resolve(db.prepare(sql).all(...params)),
    run: (sql, params = []) => {
      const info = db.prepare(sql).run(...params);
      return Promise.resolve({ changes: info.changes });
    },
  };
}

function openSqliteStore(db) {
  const database = db || require('./db').db;
  return createStore(sqliteIo(database), { backend: 'sqlite', durable: false });
}

function makePool() {
  const url = process.env.DATABASE_URL;
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
  let PoolCls = require('pg').Pool;
  if (process.env.PG_DRIVER === 'neon-serverless') {
    const n = require('@neondatabase/serverless');
    n.neonConfig.webSocketConstructor = require('ws');
    PoolCls = n.Pool;
  }
  return new PoolCls({
    connectionString: url, max: 3, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000,
    ssl: local ? false : { rejectUnauthorized: process.env.PGSSL_NO_VERIFY !== '1' },
  });
}

function pgIo(pool) {
  const q = (sql, params = []) => pool.query(toPg(sql), params);
  return {
    get: async (sql, params) => { const r = await q(sql, params); return r.rows[0] || null; },
    all: async (sql, params) => (await q(sql, params)).rows,
    run: async (sql, params) => { const r = await q(sql, params); return { changes: r.rowCount || 0 }; },
  };
}

async function openPostgresStore(pool) {
  const own = !pool;
  const p = pool || makePool();
  for (const stmt of PG_STATEMENTS) await p.query(stmt);
  return createStore(pgIo(p), { backend: 'postgres', durable: true, close: own ? () => p.end() : null });
}

module.exports = { openSqliteStore, openPostgresStore, createStore, toPg, DEFAULTS, sqliteIo, pgIo, makePool };
