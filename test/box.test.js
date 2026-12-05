'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const math = require('../server/box-math');
const market = require('../server/box-market');
const backtest = require('../server/box-backtest');
const { openSqliteStore } = require('../server/box-store');
const box = require('../server/box');

const root = path.join(__dirname, '..');

test('gates, strikes, lots, black-scholes, and settlement', () => {
  // v2 gates: SPY > 100-day, VIX < 25, VIX/VIX3M < 0.9
  const pass = math.gates({ spy: 110, sma100: 100, vix: 17, vix3m: 20 });
  assert.equal(pass.all, true);
  assert.deepEqual(pass.rows.map((r) => r.state), ['ON', 'ON', 'ON']);
  assert.equal(math.gates({ spy: 100, sma100: 100, vix: 17, vix3m: 20 }).rows[0].state, 'OFF');
  assert.equal(math.gates({ spy: 110, sma100: 100, vix: 25, vix3m: 30 }).rows[1].state, 'OFF');
  assert.equal(math.gates({ spy: 110, sma100: 100, vix: 18, vix3m: 20 }).rows[2].state, 'OFF'); // ratio 0.90 is not < 0.9
  assert.equal(math.gates({ spy: 110, sma100: null, vix: null, vix3m: null }).all, false);

  const s = math.strikes(500, 20);
  const move = 500 * 0.2 * Math.sqrt(5 / 252);
  assert.equal(s.shortK, Math.floor(500 - 0.8 * move));
  assert.equal(s.longK, Math.floor(500 - 2 * move));

  // v2 early exit and rule outcome
  const exitBar = math.earlyExitBar([{ date: '2026-12-07', close: 495 }, { date: '2026-12-08', close: 480 }, { date: '2026-12-11', close: 470 }],
    { week: '2026-12-04', expiry: '2026-12-11', shortK: 485 });
  assert.equal(exitBar.date, '2026-12-08');
  const ee = math.earlyExitPnl({ credit: 1.2, debit: 3, n: 2 });
  const wed = new Date('2026-12-09T18:00:00Z'); // 1 PM ET Wednesday
  assert.equal(math.earlyExitAdvice({ spy: 720, shortK: 712, expiry: '2026-12-11', now: wed }).level, 'ok');
  assert.equal(math.earlyExitAdvice({ spy: 714, shortK: 712, expiry: '2026-12-11', now: wed }).level, 'watch');
  assert.match(math.earlyExitAdvice({ spy: 710, shortK: 712, expiry: '2026-12-11', now: wed }).text, /EXIT SIGNAL/);
  assert.match(math.earlyExitAdvice({ spy: 710, shortK: 712, expiry: '2026-12-11', now: new Date('2026-12-09T20:50:00Z') }).text, /EXIT NOW/);
  assert.equal(math.earlyExitAdvice({ spy: 710, shortK: 712, expiry: '2026-12-11', now: new Date('2026-12-11T18:00:00Z') }).level, 'settle');
  assert.equal(math.occSymbol('SPY', '2026-12-11', 'P', 712), 'SPY261211P00712000');
  assert.equal(ee.pnl, (1.2 - 3) * 100 * 2 - 0.65 * 2 * 2 * 2); // open + close, 2 legs, 2 lots
  const spyB = [{ date: '2026-12-04', close: 500 }, { date: '2026-12-07', close: 499 }, { date: '2026-12-08', close: 498 },
    { date: '2026-12-09', close: 497 }, { date: '2026-12-10', close: 496 }, { date: '2026-12-11', close: 495 }];
  const win = math.ruleOutcome({ week: '2026-12-04', expiry: '2026-12-11', shortK: 489, longK: 476, credit: 1 }, spyB, []);
  assert.equal(win.win, true); assert.equal(win.exit, 'expiry');
  assert.ok(Math.abs(win.r - 1 / 12) < 1e-12);
  assert.equal(math.ruleOutcome({ week: '2026-12-04', expiry: '2026-12-11', shortK: 489, longK: 476, credit: 1 }, spyB.slice(0, 4), []), null);
  assert.equal(s.width, s.shortK - s.longK);
  assert.ok(s.width >= 1);

  const put = math.bsPut(100, 100, 1, 0.2);
  assert.ok(Math.abs(put - 7.9656) < 0.02, put);

  const width = 14, credit = 1.5;
  assert.equal(math.lots(240000, 0.02, width, credit), Math.floor(4800 / ((width - credit) * 100)));
  assert.equal(math.lots(1000, 0.02, width, credit), 0);
  const deep = math.settlementPnl({ shortK: 486, width: 14, credit: 1.5, spot: 400, n: 3 });
  assert.equal(deep.intrinsic, 14);
  assert.equal(deep.commission, 0.65 * 2 * 3);
  assert.equal(deep.pnl, (1.5 - 14) * 100 * 3 - deep.commission);
  const win2 = math.settlementPnl({ shortK: 486, width: 14, credit: 1.5, spot: 500, n: 3 });
  assert.equal(win2.intrinsic, 0);
  assert.ok(win2.pnl > 0);
  const natural = math.chainCredit({ bid: 2.2, ask: 2.4 }, { bid: 0.9, ask: 1.05 });
  assert.equal(natural.value, 2.2 - 1.05);
  assert.equal(math.chainCredit({ bid: 0, ask: 1 }, { bid: 0.2, ask: 0.3 }), null);

  const fri = new Date('2026-12-04T20:30:00Z');
  assert.equal(math.etParts(fri).weekday, 'Fri');
  assert.equal(math.etParts(fri).minutes, 15 * 60 + 30);
  assert.equal(math.inEvalWindow(fri), true);
  assert.equal(math.marketSession(fri), 'open');
  assert.equal(math.marketSession(new Date('2026-12-04T21:05:00Z')), 'closed');
  assert.equal(math.marketSession(new Date('2026-12-05T16:00:00Z')), 'closed');
  assert.equal(math.inEvalWindow(new Date('2026-12-04T20:24:00Z')), false);
  assert.equal(math.inEvalWindow(new Date('2026-12-04T21:00:00Z')), false);
  assert.equal(math.fridayBeforeClose(new Date('2026-12-04T19:00:00Z')), true);
  assert.equal(math.entryFriday(new Date('2026-12-03T20:30:00Z')), '2026-12-04');
  assert.equal(math.entryFriday(new Date('2026-12-05T16:00:00Z')), '2026-12-04');
  assert.equal(math.expiryFor('2026-12-04'), '2026-12-11');
  assert.equal(math.closedFriday(new Date('2026-12-04T21:05:00Z')), '2026-12-04');
  assert.equal(math.closedFriday(fri), null);

  const levelNow = Date.parse('2026-12-04T21:00:00Z');
  assert.equal(math.heartbeatLevel(null, levelNow), 'red');
  assert.equal(math.heartbeatLevel({ ts: levelNow - 60e3, db_ok: 1, health_ok: 1 }, levelNow), 'green');
  assert.equal(math.heartbeatLevel({ ts: levelNow - 9 * 60e3, db_ok: 1, health_ok: 1 }, levelNow), 'amber');
  assert.equal(math.heartbeatLevel({ ts: levelNow - 60e3, db_ok: 1, health_ok: 0 }, levelNow), 'amber');
  assert.equal(math.heartbeatLevel({ ts: levelNow - 20 * 60e3, db_ok: 1, health_ok: 1 }, levelNow), 'red');
  assert.equal(math.heartbeatLevel({ ts: levelNow - 60e3, db_ok: 0, health_ok: 1 }, levelNow), 'red');
  assert.equal(math.shouldRestart({ consecutiveFails: 2, now: 100, configured: true }).trigger, false);
  assert.equal(math.shouldRestart({ consecutiveFails: 3, now: 100, lastRestartAt: 90, cooldownMs: 50, configured: true }).reason, 'cooldown');
  assert.equal(math.shouldRestart({ consecutiveFails: 3, now: 100, configured: true }).trigger, true);
  assert.equal(math.shouldRestart({ consecutiveFails: 9, now: 100, configured: false }).reason, 'unconfigured');
});

test('snapshot uses completed sessions and quote parsers', () => {
  const friday = '2026-01-02';
  const bars = [];
  for (let i = 200; i >= 0; i--) bars.push({ date: math.addDays(friday, -i), close: 100 + (200 - i) });
  const noon = new Date('2026-01-02T17:00:00Z'); // 12:00 ET
  const snap = math.buildSnapshot({
    spyBars: bars, vixBars: [{ date: friday, close: 16 }], vix3mBars: [{ date: friday, close: 18 }],
    now: noon, lastPrice: 999, sources: { spy: 'fixture' },
  });
  assert.equal(snap.spy, 999);
  assert.notEqual(snap.spyDate, friday);
  assert.equal(snap.complete, true);
  const done = bars.slice(0, -1);
  const avg = done.reduce((s, b) => s + b.close, 0) / done.length;
  assert.ok(Math.abs(snap.sma200 - avg) < 1e-9);

  const chart = market.parseYahooChart({ chart: { result: [{ timestamp: [1704200400], indicators: { quote: [{ close: [480.5] }] }, meta: { regularMarketPrice: 481 } }] } });
  assert.equal(chart.bars.length, 1);
  assert.equal(chart.lastPrice, 481);
  const stooq = market.parseStooq('Date,Open,High,Low,Close,Volume\n2024-01-02,1,2,0.5,3,10\n');
  assert.equal(stooq.bars[0].close, 3);
  const cboe = market.parseCboeHistory('DATE,OPEN,HIGH,LOW,CLOSE\n01/02/2004,10,11,9,10.5\n');
  assert.deepEqual(cboe.bars[0], { date: '2004-01-02', close: 10.5 });
  const fridaySec = Date.parse('2026-12-11T21:00:00Z') / 1000;
  assert.equal(market.selectYahooExpiry([fridaySec], '2026-12-11'), fridaySec);
  assert.equal(market.selectYahooExpiry([Date.parse('2026-12-04T21:00:00Z') / 1000], '2026-12-11'), null);
  const y = market.parseYahooOptions({ optionChain: { result: [{ options: [{ puts: [{ strike: 489, bid: 2, ask: 2.2, contractSymbol: 'A' }, { strike: 477, bid: 0.4, ask: 0.55, contractSymbol: 'B' }] }] }] } }, 489, 477);
  assert.equal(y.short.bid, 2);
  assert.equal(y.long.ask, 0.55);
});

test('chain source falls through retries to the next source, then to the model', async () => {
  let badCalls = 0;
  market.setMarketDeps({
    sleep: async () => {},
    backoff: () => 0,
    chain: [
      { name: 'bad', run: async () => { badCalls += 1; throw new Error('down'); } },
      { name: 'good', run: async () => ({ provider: 'cboe', short: { bid: 2, ask: 2.1 }, long: { bid: 0.4, ask: 0.5 } }) },
    ],
  });
  try {
    const live = await market.loadCredit({ spy: 500, vix: 16, shortK: 489, longK: 477, expiry: '2026-12-11' });
    assert.equal(badCalls, 3);
    assert.equal(live.source, 'cboe');
    assert.equal(live.value, 1.5);
    market.setMarketDeps({ chain: [{ name: 'bad', run: async () => { throw new Error('down'); } }] });
    const model = await market.loadCredit({ spy: 500, vix: 16, shortK: 489, longK: 477, expiry: '2026-12-11' });
    assert.equal(model.source, 'model');
    assert.ok(model.value > 0);
    assert.ok(model.value < 12);
  } finally {
    market.setMarketDeps({ chain: null, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), backoff: (i) => 400 * (2 ** i) });
  }
});

test('backtest file matches the v2 re-test summary', () => {
  const bt = backtest.load();
  const sum = JSON.parse(fs.readFileSync(path.join(root, 'data/box/summary.json'), 'utf8'));
  assert.equal(bt.trades, sum.v2.trades);
  assert.equal(bt.curve.length, sum.v2.trades);
  assert.equal(bt.rules.shortSigma, math.RULES.shortSigma);
  assert.equal(bt.rules.smaDays, math.RULES.smaDays);
  assert.equal(bt.rules.termRatio, math.RULES.termRatio);
  // the compounded curve reproduces the published total return and drawdown
  const last = bt.curve[bt.curve.length - 1].equity;
  assert.ok(Math.abs((last - 1) * 100 - sum.v2.totalReturnPct) < 0.15, last);
  assert.ok(Math.abs(bt.curveMaxDdPct - sum.v2.maxDdPct) < 0.15, bt.curveMaxDdPct);
  assert.ok(sum.v2.profitFactor > sum.v1.profitFactor);
  assert.ok(sum.v2.maxDdPct > sum.v1.maxDdPct);
});

test('paper decisions are idempotent, settle once, and the heartbeat restarts only after repeated health failures', async () => {
  function memoryStore() { return openSqliteStore(new Database(':memory:')); }
  const mlDb = new Database(':memory:');
  const ml = require('../server/strategy-ml');
  mlDb.exec(ml.SQLITE);
  ml.setIoForTest(require('../server/box-store').sqliteIo(mlDb));
  function marketFor(spotOnExpiry) {
    return {
      snapshot: async () => ({
        asOf: '2026-12-04T20:30:00.000Z', asOfDate: '2026-12-04', spy: 500, sma200: 450, sma100: 460, spyDate: '2026-12-03',
        vix: 16, vixDate: '2026-12-04', vix3m: 18, vix3mDate: '2026-12-04', sources: { spy: 'test' }, warnings: [], complete: true,
      }),
      credit: async () => ({ value: 1.2, source: 'test', short: { bid: 2.2, ask: 2.4 }, long: { bid: 0.9, ask: 1.0 }, errors: [] }),
      closeOn: async () => spotOnExpiry,
    };
  }

  const store = memoryStore();
  box.setDepsForTest({ store, market: marketFor(470), now: () => new Date('2026-12-04T20:30:00Z') });
  const first = await box.evaluateNow({ manual: false });
  assert.equal(first.logged, true);
  assert.equal(first.week.status, 'open');
  const strike = math.strikes(500, 16);
  assert.equal(first.week.payload.shortK, strike.shortK);
  assert.equal(first.week.payload.longK, strike.longK);
  const expectedLots = math.lots(240000, 0.02, strike.width, 1.2);
  assert.equal(first.week.payload.lots, expectedLots);
  assert.ok(expectedLots >= 1);
  const views = first.week.payload.views;
  assert.equal(views.find((v) => v.account === 100000).lots, math.lots(100000, 0.02, strike.width, 1.2));
  assert.equal(views.find((v) => v.account === 140000).lots, math.lots(140000, 0.02, strike.width, 1.2));
  assert.equal(views.find((v) => v.account === 100000).oneLot.lots, 1);
  const second = await box.evaluateNow({ manual: true });
  assert.equal(second.alreadyLogged, true);
  assert.equal((await store.listWeeks()).length, 1);

  box.setDepsForTest({ store, market: marketFor(470), now: () => new Date('2026-12-11T21:05:00Z') });
  const settled = await box.catchUp({ reason: 'test' });
  assert.equal(settled.settled.length, 1);
  const pnl = math.settlementPnl({ shortK: strike.shortK, width: strike.width, credit: 1.2, spot: 470, n: expectedLots });
  assert.equal(settled.settled[0].payload.settle.pnl, pnl.pnl);
  assert.equal(settled.settled[0].payload.settle.intrinsic, Math.min(Math.max(strike.shortK - 470, 0), strike.width));
  const again = await box.catchUp({ reason: 'test' });
  assert.equal(again.settled.length, 0);
  assert.equal((await store.listWeeks()).filter((w) => w.status === 'closed').length, 1);

  const late = memoryStore();
  box.setDepsForTest({ store: late, market: marketFor(470), now: () => new Date('2026-12-04T21:10:00Z') });
  const missed = await box.catchUp({ reason: 'test' });
  assert.equal(missed.settled.length, 0);
  assert.equal(missed.missed.status, 'skip');
  assert.match(missed.missed.reason, /passed/);
  const weeks = await late.listWeeks();
  assert.equal(weeks.some((w) => w.status === 'open'), false);

  const early = memoryStore();
  box.setDepsForTest({ store: early, market: marketFor(470), now: () => new Date('2026-12-03T20:30:00Z') });
  const preview = await box.evaluateNow({ manual: true });
  assert.equal(preview.logged, false);
  assert.match(preview.reason, /Friday/);

  const blocked = memoryStore();
  box.setDepsForTest({
    store: blocked,
    now: () => new Date('2026-12-04T20:40:00Z'),
    market: { snapshot: async () => ({ complete: false, warnings: ['VIX unavailable'], spy: null, sma200: null, vix: null, vix3m: null, sources: {} }) },
  });
  await assert.rejects(() => box.evaluateNow({ manual: false }), /VIX/);
  assert.equal((await blocked.listWeeks()).length, 0);
  const manualHeld = await box.evaluateNow({ manual: true });
  assert.equal(manualHeld.logged, false);
  assert.match(manualHeld.error, /VIX/);

  const hb = memoryStore();
  let restarts = 0;
  box.setDepsForTest({
    store: hb,
    now: () => new Date('2026-12-03T16:00:00Z'),
    market: marketFor(470),
    ping: async () => ({ ok: false, error: 'down', ms: 4 }),
    restart: async () => { restarts += 1; return { via: 'test' }; },
  });
  await box.runHeartbeat({ owner: 'worker' });
  await box.runHeartbeat({ owner: 'worker' });
  assert.equal(restarts, 0);
  const third = await box.runHeartbeat({ owner: 'worker' });
  assert.equal(restarts, 1);
  assert.equal(third.restart.triggered, true);
  const fourth = await box.runHeartbeat({ owner: 'worker' });
  assert.equal(restarts, 1);
  assert.equal(fourth.restart.triggered, false);
  const skipped = await box.runHeartbeat({ owner: 'cron' });
  assert.equal(skipped.skipped, true);

  const stats = math.paperStats(await store.listWeeks());
  assert.equal(stats.closed, 1);
  assert.equal(stats.cumulativePnl, pnl.pnl);

  const stuck = memoryStore();
  await stuck.insertWeek({
    week: '2026-12-04', status: 'open', reason: null,
    payload: { action: 'open', shortK: 489, longK: 477, width: 12, credit: 1.2, lots: 1, expiry: '2026-12-11' },
  });
  box.setDepsForTest({
    store: stuck,
    now: () => new Date('2026-12-18T20:30:00Z'),
    market: { ...marketFor(null), closeOn: async () => null },
  });
  await assert.rejects(() => box.catchUp({ reason: 'test' }), /unavailable/);
  const stuckWeeks = await stuck.listWeeks();
  assert.equal(stuckWeeks.find((w) => w.week === '2026-12-04').status, 'open');
  assert.equal(stuckWeeks.find((w) => w.week === '2026-12-18').status, 'open');

  const marked = memoryStore();
  await marked.insertWeek({
    week: '2026-12-04', status: 'open', reason: null,
    payload: { action: 'open', shortK: 489, longK: 477, width: 12, credit: 1.2, lots: 1, expiry: '2026-12-11' },
  });
  box.setDepsForTest({
    store: marked,
    now: () => new Date('2026-12-05T16:00:00Z'),
    market: {
      snapshot: async () => ({
        asOf: '2026-12-05T16:00:00.000Z', asOfDate: '2026-12-05', spy: 520, sma200: 450, spyDate: '2026-12-04',
        vix: 16, vixDate: '2026-12-05', vix3m: 18, vix3mDate: '2026-12-05', sources: {}, warnings: [], complete: true,
      }),
      credit: async ({ shortK }) => (shortK === 489
        ? { value: 0.5, source: 'test', short: { bid: 1, ask: 1.1, mid: 1.05 }, long: { bid: 0.5, ask: 0.6, mid: 0.55 } }
        : { value: 2, source: 'test', short: { bid: 5, ask: 5.2, mid: 5.1 }, long: { bid: 1, ask: 1.2, mid: 1.1 } }),
      closeOn: async () => null,
    },
  });
  const dash = await box.dashboard({ fresh: true });
  assert.equal(dash.mtm.source, 'chain-mid');
  assert.equal(dash.mtm.debit, 0.5);

  ml.setIoForTest(null);
  box.setDepsForTest(null);
  process.env.DATABASE_URL = 'postgres://127.0.0.1:1/none';
  const firstStore = box.getStore();
  await assert.rejects(firstStore);
  const secondStore = box.getStore();
  assert.notStrictEqual(secondStore, firstStore);
  await assert.rejects(secondStore);
  delete process.env.DATABASE_URL;
  box.setDepsForTest(null);
});

test('nav, route, and render schedule include Contango Shield', () => {
  const shell = fs.readFileSync(path.join(root, 'public/shell.js'), 'utf8');
  assert.match(shell, /label: 'Contango Shield'/);
  assert.match(shell, /href: '\/contango-shield'/);
  const index = fs.readFileSync(path.join(root, 'server/index.js'), 'utf8');
  assert.match(index, /\/contango-shield/);
  assert.match(index, /redirect\(302, '\/contango-shield'\)/);
  assert.match(index, /require\('\.\/box'\)/);
  const yaml = fs.readFileSync(path.join(root, 'render.yaml'), 'utf8');
  assert.match(yaml, /quantsignal-contango-shield-worker/);
  assert.match(yaml, /quantsignal-contango-shield-heartbeat/);
  assert.match(yaml, /\*\/5 \* \* \* \*/);
  assert.match(yaml, /DATABASE_URL/);
  assert.match(yaml, /BOX_HEALTH_URL/);
  const page = fs.readFileSync(path.join(root, 'public/box.html'), 'utf8');
  assert.match(page, /Contango Shield: Weekly SPY Put Spread/);
  assert.match(page, /Evaluate now/);
  const storeSrc = fs.readFileSync(path.join(root, 'server/box-store.js'), 'utf8');
  assert.match(storeSrc, /contango_shield_weeks/);
  assert.doesNotMatch(storeSrc, /box_weeks/);
});
