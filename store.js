// Persistence for the Zone Monitor: Neon / any Postgres when DATABASE_URL is set, otherwise a JSON file in /tmp.
// Two tables: zone_history (one row per trading day: +GEX breadth, SPY gamma) and zone_cache (latest credit / breadth /
// gamma snapshots, so a restarted server shows the last readings instantly instead of a 6-minute blank).
"use strict";
const fs = require("fs");
const URL_ = process.env.DATABASE_URL || "";
const FILE = process.env.ZONE_HISTORY || "/tmp/zone-history.json";
let pool = null, ready = null, mode = "file";

if (URL_) {
  const { Pool } = require("pg");
  const local = /@(localhost|127\.0\.0\.1)[:/]/.test(URL_);
  pool = new Pool({ connectionString: URL_, ssl: require("./pg-ssl")(URL_), max: 3, idleTimeoutMillis: 30000, connectionTimeoutMillis: 15000 });
  pool.on("error", () => {});                          // Neon closes idle connections; the pool reconnects on next use
  mode = "postgres";
  ready = pool.query(`
    CREATE TABLE IF NOT EXISTS zone_history (day date PRIMARY KEY, breadth double precision, spy_norm double precision, n integer, updated_at timestamptz NOT NULL DEFAULT now());
    ALTER TABLE zone_history ADD COLUMN IF NOT EXISTS extra jsonb;
    CREATE TABLE IF NOT EXISTS zone_cache (key text PRIMARY KEY, data jsonb NOT NULL, at timestamptz NOT NULL);`).catch(e => { lastErr = e.message; downUntil = Date.now() + 10 * 60e3; });
}
const fileRead = () => { try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return {}; } };
const fileWrite = o => { try { fs.writeFileSync(FILE, JSON.stringify(o)); } catch {} };

// Circuit breaker: when Postgres refuses (e.g. Neon "quota exceeded", connection timeouts) every call would wait up to
// 15 s and then fail, so restores came back empty and pages waited on it. After one failure the store uses the /tmp file
// copy (always written alongside) for 10 minutes, then tries Postgres again.
let downUntil = 0, lastErr = null;
// Netlify Blobs: durable copy on the Netlify host itself (no quota shared with the database). Silently off elsewhere.
let blobs = null, blobErr = null; const blobAt = {};
function blobStore() {
  if (blobs !== null) return blobs;
  try { const { getStore } = require("@netlify/blobs"); blobs = getStore({ name: "qs-cache", consistency: "strong" }); }
  catch (e) { blobs = false; blobErr = e.message; }
  return blobs;
}
const bkey = k => "c/" + String(k).replace(/[^A-Za-z0-9._-]/g, "_");
async function blobGet(k) { const b = blobStore(); if (!b) return null; try { return await b.get(k, { type: "json" }); } catch (e) { blobErr = e.message; return null; } }
async function blobSet(k, v) { const b = blobStore(); if (!b) return; try { await b.setJSON(k, v); } catch (e) { blobErr = e.message; } }
async function blobAll() {
  const b = blobStore(); if (!b) return {};
  try { const { blobs: list } = await b.list({ prefix: "c/" }); const out = {};
    await Promise.all(list.map(async x => { const v = await blobGet(x.key); if (v && v.key) out[v.key] = { data: v.data, at: v.at }; })); return out; }
  catch (e) { blobErr = e.message; return {}; }
}
async function pg(sql, args) {
  if (!pool || Date.now() < downUntil) throw new Error("postgres unavailable: " + (lastErr || "not configured"));
  try { await ready; return await pool.query(sql, args); }
  catch (e) { lastErr = e.message; downUntil = Date.now() + 10 * 60e3; ready = Promise.resolve(); throw e; }
}
const usePg = () => pool && Date.now() >= downUntil;
function fileHistory() { const o = fileRead(); return o.history || {}; }

async function loadHistory() {
  if (usePg()) {
    try {
      const r = await pg("SELECT to_char(day,'YYYY-MM-DD') AS day, breadth, spy_norm, n, extra FROM zone_history ORDER BY day DESC LIMIT 400");
      return Object.fromEntries(r.rows.map(x => [x.day, { breadth: x.breadth, spyNorm: x.spy_norm, n: x.n, cohorts: x.extra && x.extra.cohorts || null }]));
    } catch {}
  }
  const f = fileHistory(), b = await blobGet("zone-history");
  return b && Object.keys(b).length >= Object.keys(f).length ? b : f;
}
async function saveDay(day, v) {
  const o = fileRead(); const h = o.history || {}; h[day] = v; fileWrite({ ...o, history: h });
  const bh = (await blobGet("zone-history")) || {}; await blobSet("zone-history", { ...bh, ...h });
  if (!usePg()) return;
  await pg(`INSERT INTO zone_history (day, breadth, spy_norm, n, extra, updated_at) VALUES ($1,$2,$3,$4,$5,now())
    ON CONFLICT (day) DO UPDATE SET breadth=EXCLUDED.breadth, spy_norm=EXCLUDED.spy_norm, n=EXCLUDED.n, extra=EXCLUDED.extra, updated_at=now()`, [day, v.breadth, v.spyNorm, v.n, JSON.stringify({ cohorts: v.cohorts || null })]).catch(() => {});
}
async function loadCache() {
  const file = fileRead().cache || {};
  for (const [k, v] of Object.entries(await blobAll())) if (!file[k] || (v.at || 0) > (file[k].at || 0)) file[k] = v;
  if (usePg()) {
    try {
      const r = await pg("SELECT key, data, extract(epoch from at)*1000 AS at FROM zone_cache");
      const db = Object.fromEntries(r.rows.map(x => [x.key, { data: x.data, at: Number(x.at) }]));
      for (const [k, v] of Object.entries(file)) if (!db[k] || (v.at || 0) > (db[k].at || 0)) db[k] = v;   // newest copy wins
      return db;
    } catch {}
  }
  return file;
}
async function saveCache(key, data, at) {
  const o = fileRead(); fileWrite({ ...o, cache: { ...(o.cache || {}), [key]: { data, at } } });
  if (key === "gamma-progress" || Date.now() - (blobAt[key] || 0) >= 60e3) { blobAt[key] = Date.now(); await blobSet(bkey(key), { key, data, at }); }   // at most once a minute per key
  if (!usePg()) return;
  await pg(`INSERT INTO zone_cache (key, data, at) VALUES ($1,$2,to_timestamp($3/1000.0)) ON CONFLICT (key) DO UPDATE SET data=EXCLUDED.data, at=EXCLUDED.at`, [key, JSON.stringify(data), at]).catch(() => {});
}
module.exports = { mode: () => (mode === "postgres" && Date.now() < downUntil ? "file (postgres down: " + String(lastErr || "").slice(0, 60) + ")" : mode) + (blobStore() ? " + netlify blobs" : ""), pgError: () => lastErr, blobs: () => (blobStore() ? "on" : "off") + (blobErr ? " (" + blobErr.slice(0, 80) + ")" : ""), loadHistory, saveDay, loadCache, saveCache };
