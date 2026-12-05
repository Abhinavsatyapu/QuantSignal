'use strict';
// Contango Shield cron entry. Same heartbeat as the worker. If the worker's lock is still fresh this process exits 0
// without logging another week. DATABASE_URL is required so the paper book is not left on an ephemeral disk.
require('dotenv').config({ path: require('path').resolve(__dirname, '..', '.env'), quiet: true });
const log = require('./log');
const { runHeartbeat, closeStore } = require('./box');

async function main() {
  if (!process.env.DATABASE_URL) {
    log.error('box.cron_not_durable', { error: 'DATABASE_URL is not set on the cron service. Refusing to run against an ephemeral SQLite file.' });
    process.exit(1);
  }
  try {
    const out = await runHeartbeat({ owner: 'cron' });
    try { await require('./ps').runCycle({ owner: 'cron' }); }
    catch (e) { log.error('ps.cron_failed', { error: e.message }); }
    await closeStore();
    process.exit(out && out.code ? 1 : 0);
  } catch (e) {
    log.error('box.cron_failed', { error: e.message });
    try { await closeStore(); } catch { /* ignore */ }
    process.exit(1);
  }
}

if (require.main === module) main();
module.exports = { main };
