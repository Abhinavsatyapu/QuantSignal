'use strict';
// Local fallback store when DATABASE_URL is not set: Node's built-in SQLite (no native dependency).
// On Render without Postgres this lives in /tmp and is lost on a new instance; set DATABASE_URL to keep history.
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const file = process.env.STRATEGY_DB || path.join(process.env.DATA_DIR || '/tmp', 'strategies.db');
let db;
try { db = new DatabaseSync(file); } catch { db = new DatabaseSync(':memory:'); }
try { db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;'); } catch { /* memory db */ }
module.exports = { db, file };
