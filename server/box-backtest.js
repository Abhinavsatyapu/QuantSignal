'use strict';
const fs = require('fs');
const path = require('path');
const { backtestEquity } = require('./box-math');

const DIR = path.join(__dirname, '..', 'data', 'box');
let cache = null;

function load() {
  if (cache) return cache;
  const summary = JSON.parse(fs.readFileSync(path.join(DIR, 'summary.json'), 'utf8'));
  const text = fs.readFileSync(path.join(DIR, 'trades_spy_contango.csv'), 'utf8');
  const trades = text.trim().split(/\r?\n/).slice(1).filter(Boolean).map((line) => {
    const [entry, exit, ret] = line.split(',');
    return { entry, exit, ret_pct: Number(ret) };
  });
  const scaled = backtestEquity(trades, 0.5);
  cache = {
    ...summary,
    curve: scaled.curve,
    curveMaxDdPct: scaled.maxDdPct,
    curveNote: 'Compounded trade returns from the uploaded CSV. Each ret_pct is the 4% engine, scaled by 0.5 to the 2% risk used on this page. The published max drawdown is the daily path from the summary, not this trade-only curve.',
  };
  return cache;
}

module.exports = { load };
