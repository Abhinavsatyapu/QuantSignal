'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const m = require('../server/ps-math');
const ml = require('../server/strategy-ml');
const { sqliteIo } = require('../server/box-store');

const root = path.join(__dirname, '..');

function weekdays(from, n) {
  const out = []; let d = from;
  while (out.length < n) { const dow = new Date(d + 'T00:00:00Z').getUTCDay(); if (dow >= 1 && dow <= 5) out.push(d); d = m.addDays(d, 1); }
  return out;
}

test('weekly rows, signal, stop and Friday exit', () => {
  assert.equal(m.weekFriday('2026-12-07'), '2026-12-11');
  assert.equal(m.weekFriday('2026-12-05'), '2026-12-04');
  const days = weekdays('2026-01-05', 10);
  const bars = days.map((date, i) => ({ date, open: 100, high: 102, low: 99, close: 101 }));
  // entry Monday 2026-01-12 open 100; Wednesday low hits the 8% stop
  bars[7] = { date: days[7], open: 95, high: 96, low: 90, close: 91 };
  const st = m.walkPosition(bars, '2026-01-09');
  assert.equal(st.state, 'closed');
  assert.equal(st.reason, 'stop');
  assert.equal(st.exit, 92);
  // gap through the stop fills at the open
  bars[7] = { date: days[7], open: 85, high: 86, low: 84, close: 85 };
  assert.equal(m.walkPosition(bars, '2026-01-09').exit, 85);
  bars[7] = { date: days[7], open: 100, high: 102, low: 99, close: 101 };
  const fri = m.walkPosition(bars, '2026-01-09');
  assert.equal(fri.reason, 'Friday close');
  assert.equal(fri.exitDate, '2026-01-16');
  // still open mid-week
  assert.equal(m.walkPosition(bars.slice(0, 7), '2026-01-09').state, 'open');
  assert.equal(m.walkPosition(bars.slice(0, 5), '2026-01-09').state, 'pending');
  // holiday Friday: exit at Thursday close once the next week's first bar exists
  const hol = bars.slice(0, 9).concat([{ date: '2026-01-19', open: 100, high: 101, low: 99, close: 100 }]);
  const h = m.walkPosition(hol, '2026-01-09');
  assert.equal(h.exitDate, '2026-01-15');

  const pnl = m.pnlFor(100, 110);
  assert.ok(Math.abs(pnl.pnl - (150 * 10 - 0.0005 * 15000 - 0.0005 * 150 * 110)) < 1e-9);

  const w = { s20: 95, s50: 100, s200: 90, cl: 98, sq: 1, clpos: 0.85 };
  assert.equal(m.checkSignal(w, { q_above50: true }).pass, true);
  assert.equal(m.checkSignal(w, { q_above50: false }).pass, false);
  assert.equal(m.checkSignal({ ...w, clpos: 0.7 }, { q_above50: true }).pass, false);
  const picks = m.pick([{ tkr: 'B', rng_rel: 0.5 }, { tkr: 'A', rng_rel: 0.4 }, ...Array.from({ length: 9 }, (_, i) => ({ tkr: 'Z' + i, rng_rel: 0.9 }))]);
  assert.equal(picks.length, 8);
  assert.equal(picks[0].tkr, 'A');
});

test('logistic model learns a separable signal and scores rows', () => {
  const X = [], y = [];
  for (let i = 0; i < 400; i++) { const a = (i % 20) / 10 - 1; X.push([a, Math.sin(i)]); y.push(a > 0 ? 1 : 0); }
  const mod = ml.fitLogistic(X, y);
  assert.ok(ml.predict(mod, [0.8, 0]) > 0.8);
  assert.ok(ml.predict(mod, [-0.8, 0]) < 0.2);
  assert.ok(ml.auc(X.map((x) => ml.predict(mod, x)), y) > 0.95);
});

test('paper cycle books after the Friday close, fills Monday, exits Friday, labels ML rows, catches up after downtime', async () => {
  const db = new Database(':memory:');
  const ps = require('../server/ps');
  db.exec(ps.SQLITE); db.exec(ml.SQLITE);
  const io = sqliteIo(db);
  ml.setIoForTest(io);

  // 260 weekdays of a steady uptrend, then a 3-week pullback and a tight, strong-closing week ending Fri 2026-12-04
  const days = weekdays('2025-11-24', 275);
  const fridayIdx = days.indexOf('2026-12-04');
  assert.ok(fridayIdx > 230);
  const mk = (n) => days.slice(0, n).map((date, i) => {
    let c = 50 + i * 0.25;
    if (i > fridayIdx - 15 && i <= fridayIdx) c = 50 + (fridayIdx - 15) * 0.25 - (i - (fridayIdx - 15)) * 1.2;
    if (i > fridayIdx - 5 && i <= fridayIdx) c = 50 + (fridayIdx - 15) * 0.25 - 10 * 1.2 + (i - (fridayIdx - 5)) * 0.05;
    if (i > fridayIdx) c = 50 + (fridayIdx - 15) * 0.25 - 10 * 1.2 + 0.25 + (i - fridayIdx) * 0.3;
    const tight = i > fridayIdx - 5 && i <= fridayIdx;
    return { date, open: c - 0.05, high: c + (tight ? 0.06 : 0.9), low: c - (tight ? 0.06 : 0.9), close: c };
  });
  const qqq = days.map((date, i) => ({ date, open: 300 + i, high: 301 + i, low: 299 + i, close: 300 + i }));
  const vix = days.map((date) => ({ date, open: 15, high: 15, low: 15, close: 15 }));
  let n = fridayIdx + 1; // data through Friday 12/04
  const data = () => Promise.resolve({ stocks: { TEST: mk(n) }, qqq: qqq.slice(0, n), vix: vix.slice(0, n), sources: { TEST: 'fixture' }, errors: {}, lastCompleted: days[n - 1] });
  let now = new Date('2026-12-05T03:00:00Z');
  ps.setDepsForTest({ io, data, now: () => now });

  const w = m.weeklyRows(mk(n)).find((x) => x.week === '2026-12-04');
  assert.equal(m.checkSignal(w, m.marketOn(qqq.slice(0, n), vix, '2026-12-04')).pass, true, JSON.stringify(m.checkSignal(w, m.marketOn(qqq, vix, '2026-12-04')).tests));

  const r1 = await ps.runCycle({ owner: 'test' });
  assert.equal(r1.booked, 1);
  assert.equal(r1.logged, 1);
  const again = await ps.runCycle({ owner: 'test' });
  assert.equal(again.booked, 0); // one scan per week
  let dash = await ps.dashboard();
  assert.equal(dash.open[0].status, 'pending');
  assert.equal(dash.backtest.v2.trades > 1000, true);
  const first = await ps.summaryLite();
  assert.equal(first.week, '2026-12-04');
  assert.equal(first.names[0].tkr, 'TEST');
  assert.equal(first.names[0].buy, true);
  assert.equal(first.names[0].tests.length, 5);
  assert.ok(first.names[0].tests.every((t) => t.pass));

  // the worker was down all week: the next cycle fills Monday's open and exits at Friday's close in one go
  n = fridayIdx + 6; now = new Date('2026-12-12T03:00:00Z');
  const r2 = await ps.runCycle({ owner: 'test' });
  assert.equal(r2.closed, 1);
  assert.equal(r2.labeled, 1);
  dash = await ps.dashboard();
  const c = dash.closed[0];
  const bars = mk(n);
  assert.equal(c.entry, bars[fridayIdx + 1].open);
  assert.equal(c.exit, bars[fridayIdx + 5].close);
  assert.equal(c.reason, 'Friday close');
  assert.ok(Math.abs(c.pnl - m.pnlFor(c.entry, c.exit).pnl) < 1e-9);
  assert.equal(dash.stats.closed, 1);
  const ev = await ml.events('pullback_squeeze', { labeledOnly: true });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].label, c.exit > c.entry * 1.001 ? 1 : 0);
  // the shadow model trained on the shipped backtest seed
  assert.ok(dash.ml.model && dash.ml.model.seedRows > 1000);
  assert.equal(dash.ml.mode, 'shadow');
  const lite = await ps.summaryLite();
  assert.equal(lite.name, 'Pullback-Squeeze Weekly Long');
  assert.equal(lite.href, '/pullback-squeeze');
  assert.equal(lite.paper.closed, 1);
  assert.ok(lite.backtest.profitFactor > 1);
  assert.equal(lite.week, '2026-12-11'); // the following week's scan is now the latest

  ml.setIoForTest(null);
  ps.setDepsForTest(null);
});

test('nav, routes, worker and Docker include Pullback-Squeeze', () => {
  const shell = fs.readFileSync(path.join(root, 'public/shell.js'), 'utf8');
  assert.match(shell, /href: '\/pullback-squeeze'/);
  const index = fs.readFileSync(path.join(root, 'server/index.js'), 'utf8');
  assert.match(index, /pullback-squeeze\.html/);
  assert.match(index, /require\('\.\/ps'\)\.router\(\)/);
  assert.match(fs.readFileSync(path.join(root, 'server/box-worker.js'), 'utf8'), /require\('\.\/ps'\)\.runCycle/);
  assert.match(fs.readFileSync(path.join(root, 'server/box-cron.js'), 'utf8'), /require\('\.\/ps'\)\.runCycle/);
  assert.match(fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8'), /COPY data\/pullback/);
  const overview = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  assert.match(overview, /href="\/contango-shield"/);
  assert.match(overview, /href="\/pullback-squeeze"/);
  assert.match(overview, /strategy-cards\.js/);
  assert.match(fs.readFileSync(path.join(root, 'server/ps.js'), 'utf8'), /\/strategies\/summary/);
  const sum = JSON.parse(fs.readFileSync(path.join(root, 'data/pullback/summary.json'), 'utf8'));
  assert.equal(sum.status, 'watch-only');
  assert.ok(sum.v2.profitFactor > sum.baseline.profitFactor);
});
