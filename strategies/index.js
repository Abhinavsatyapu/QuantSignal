'use strict';
// Contango Shield + Pullback-Squeeze inside the portal process. Paper only: nothing here sends a broker order.
// start(): one catch-up on boot, then a check-in every 5 minutes (Friday evaluation, early exits, settlement,
// Pullback-Squeeze scan/fills/stops/exits, ML labels and the daily shadow-model retrain).
// handle(): the JSON endpoints under /api/contango-shield, /api/pullback-squeeze and /api/strategies/summary.
const box = require('./box');
const ps = require('./ps');
const log = require('./log');

const PAGES = { '/contango-shield': 'box.html', '/box': 'box.html', '/pullback-squeeze': 'pullback-squeeze.html' };
let timer = null;
let running = false;

async function tick(owner) {
  if (running) return;
  running = true;
  try {
    try { await box.runHeartbeat({ owner }); } catch (e) { log.error('box.tick_failed', { owner, error: e.message }); }
    try { await ps.runCycle({ owner }); } catch (e) { log.error('ps.tick_failed', { owner, error: e.message }); }
  } finally { running = false; }
}

function start() {
  if (timer) return;
  setTimeout(() => {
    box.catchUp({ reason: 'startup' }).catch((e) => log.error('box.startup_catchup_failed', { error: e.message }))
      .finally(() => tick('portal-start'));
  }, 15000);
  timer = setInterval(() => tick('portal'), 5 * 60 * 1000);
  if (timer.unref) timer.unref();
  log.info('strategies.started', { every: '5m' });
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

/** Returns true when the request was answered here. */
async function handle(req, res, url) {
  const p = url.pathname;
  if (p.startsWith('/api/contango-shield') || p.startsWith('/api/box')) {
    const body = req.method === 'POST' ? await readBody(req) : null;
    return box.handle(req, res, url, body);
  }
  if (p.startsWith('/api/pullback-squeeze') || p === '/api/strategies/summary') return ps.handle(req, res, url);
  return false;
}

module.exports = { start, handle, tick, PAGES };
