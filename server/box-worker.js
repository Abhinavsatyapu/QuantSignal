'use strict';
// Contango Shield + Pullback-Squeeze always-on heartbeat. Render cron on this Docker image cold-starts every run, so the 5-minute check lives here
// and the cron (*/5 * * * *) is only the watchdog. The lock in the paper book keeps them from double-logging.
require('dotenv').config({ path: require('path').resolve(__dirname, '..', '.env'), quiet: true });
const log = require('./log');
const { runHeartbeat, closeStore } = require('./box');

const INTERVAL = Number(process.env.BOX_HEARTBEAT_MS || 5 * 60 * 1000);

async function tick() {
  try {
    const out = await runHeartbeat({ owner: 'worker' });
    log.info('box.worker_tick', { skipped: !!out.skipped, code: out.code });
  } catch (e) {
    log.error('box.worker_tick_failed', { error: e.message });
  }
  try {
    const ps = await require('./ps').runCycle({ owner: 'worker' });
    log.info('ps.worker_tick', ps);
  } catch (e) {
    log.error('ps.worker_tick_failed', { error: e.message });
  }
}

async function main() {
  if (!process.env.DATABASE_URL) {
    log.error('box.worker_not_durable', { error: 'DATABASE_URL is not set. The worker would not share the paper book with the web service.' });
    process.exit(1);
  }
  log.info('box.worker_start', { intervalMs: INTERVAL });
  await tick();
  const timer = setInterval(tick, INTERVAL);
  const stop = () => {
    clearInterval(timer);
    log.info('box.worker_stop', {});
    closeStore().finally(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (require.main === module) main();
module.exports = { main };
