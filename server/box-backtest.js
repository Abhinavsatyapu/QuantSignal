'use strict';
const fs = require('fs');
const path = require('path');
const { backtestEquity } = require('./box-math');

const DIR = path.join(__dirname, '..', 'data', 'box');
let cache = null;

/** v2 re-test summary plus the compounded 2%-risk equity curve from trades_v2.csv (ret_pct is already at 2% risk). */
function load() {
  if (cache) return cache;
  const summary = JSON.parse(fs.readFileSync(path.join(DIR, 'summary.json'), 'utf8'));
  const text = fs.readFileSync(path.join(DIR, 'trades_v2.csv'), 'utf8');
  const trades = text.trim().split(/\r?\n/).slice(1).filter(Boolean).map((line) => {
    const [exit, ret] = line.split(',');
    return { exit, ret_pct: Number(ret) };
  });
  const eq = backtestEquity(trades, 1);
  const v2 = summary.v2 || {};
  cache = {
    ...summary,
    // flat fields kept for older page code
    trades: v2.trades, winRate: v2.winRate, profitFactor: v2.profitFactor, maxDdPct: v2.maxDdPct, cagrPct: v2.cagrPct,
    totalReturnPct: v2.totalReturnPct, avgWinPct: v2.avgWinPct, avgLossPct: v2.avgLossPct, first: v2.first, last: v2.last,
    curve: eq.curve,
    curveMaxDdPct: eq.maxDdPct,
    curveNote: 'Compounded weekly results of the v2 rules at 2% risk, Sep 2009 to Nov 2026, from the independent re-test.',
  };
  return cache;
}

module.exports = { load };
