'use strict';
// Pure rules for Contango Shield: weekly SPY put credit spread, contango filter.
// No I/O. Settlement and sizing match the page spec; the model credit matches hw.py (r = 0, flat VIX).

const COMMISSION = 0.65; // USD per contract per leg, charged once at settlement
const LEGS = 2;
const EVAL_START_MIN = 15 * 60 + 25; // 15:25 ET, so a 15:30 check and a slightly early restart both qualify
const EVAL_END_MIN = 16 * 60; // 16:00 ET, the cash close. At or after this, do not open.
const HEARTBEAT_MS = 5 * 60 * 1000;
const STALE_DAYS = 4;

// v2 rules, chosen on Sep 2009–2017 and checked on 2018–Nov 2026 (independent re-test, see data/box/summary.json).
const RULES = Object.freeze({
  version: 'v2',
  shortSigma: 0.8,   // short put 0.8 weekly σ below SPY
  longSigma: 2.0,    // long put 2 weekly σ below SPY
  smaDays: 100,      // SPY must close above its 100-day average
  vixCap: 25,        // VIX under 25
  termRatio: 0.9,    // VIX / VIX3M under 0.9 (clear contango)
  earlyExit: 'Close at the close of any day before expiry when SPY closes below the short strike.',
});

const RISK_NOTE = 'Paper trading only: this page never sends an order to a broker. The pattern is many small wins and infrequent losses capped at the spread width, sized so a full loss is about 2% of the account. The v2 backtest (Sep 2009–Nov 2026) prices both legs with Black-Scholes at VIX with $0.05 per leg of costs, checks the early exit only at daily closes, and cannot see intraday gaps, so real drawdowns can be deeper. A live credit uses the natural market (short bid minus long ask) when a chain quote exists, and otherwise the same flat-VIX model, marked "model". US holidays that fall on Friday are not moved to Thursday.';

function normCdf(x) {
  // Abramowitz and Stegun 7.1.26 erf, then Φ(x) = ½ (1 + erf(x / √2)).
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const t = 1 / (1 + p * ax);
  const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
  return 0.5 * (1 + sign * y);
}

/** Black-Scholes put with r = 0, matching hw.py. v is annual volatility in decimal. */
function bsPut(S, K, T, v) {
  if (!(S > 0) || !(K > 0) || !(T > 0) || !(v > 0)) return NaN;
  const vol = v * Math.sqrt(T);
  const d1 = (Math.log(S / K) + 0.5 * v * v * T) / vol;
  const d2 = d1 - vol;
  return K * normCdf(-d2) - S * normCdf(-d1);
}

function weeklySigma(spy, vix) {
  return spy * (vix / 100) * Math.sqrt(5 / 252);
}

function strikes(spy, vix, rules = RULES) {
  const sigma = weeklySigma(spy, vix);
  let shortK = Math.floor(spy - rules.shortSigma * sigma);
  let longK = Math.floor(spy - rules.longSigma * sigma);
  if (longK >= shortK) longK = shortK - 1;
  return { sigma, shortK, longK, width: shortK - longK };
}

function commissionFor(lots) {
  const n = Math.max(0, lots | 0);
  return COMMISSION * LEGS * n;
}

function lots(account, riskPct, width, credit) {
  const denom = (width - credit) * 100;
  if (!(account > 0) || !(riskPct > 0) || !(denom > 0)) return 0;
  return Math.floor((riskPct * account) / denom);
}

function economics({ shortK, width, credit, n }) {
  const qty = Math.max(0, n | 0);
  const commission = commissionFor(qty);
  const maxLoss = (width - credit) * 100 * qty;
  return {
    lots: qty,
    credit,
    width,
    commission,
    maxLoss,
    maxLossAfterFees: maxLoss + commission,
    maxProfit: credit * 100 * qty - commission,
    breakeven: shortK - credit,
  };
}

function settlementPnl({ shortK, width, credit, spot, n }) {
  const qty = Math.max(0, n | 0);
  const intrinsic = Math.min(Math.max(shortK - spot, 0), width);
  const perShare = credit - intrinsic;
  const gross = perShare * 100 * qty;
  const commission = commissionFor(qty);
  return { intrinsic, perShare, gross, commission, pnl: gross - commission, spot };
}

function chainCredit(short, long) {
  if (!short || !long) return null;
  const sb = Number(short.bid), sa = Number(short.ask), lb = Number(long.bid), la = Number(long.ask);
  if (!(sb > 0) || !(la > 0) || !(sa >= sb) || !(la >= lb)) return null;
  const natural = sb - la;
  if (!(natural > 0)) return null;
  return {
    value: natural,
    short: { bid: sb, ask: sa, mid: (sb + sa) / 2, symbol: short.symbol || null },
    long: { bid: lb, ask: la, mid: (lb + la) / 2, symbol: long.symbol || null },
  };
}

/** hw.py credit at the strikes we would actually trade, including the 2 × 0.5 bp spot haircut. */
function modelCredit(spy, shortK, longK, vix) {
  const v = vix / 100;
  const T = 5 / 252;
  const raw = bsPut(spy, shortK, T, v) - bsPut(spy, longK, T, v);
  const haircut = 2 * 0.00005 * spy;
  return { value: raw - haircut, raw, haircut, source: 'model' };
}

function modelMarkDebit(spy, vix, shortK, longK, yearFrac) {
  const v = vix / 100;
  const T = Math.max(yearFrac, 1 / 252 / 8);
  const debit = bsPut(spy, shortK, T, v) - bsPut(spy, longK, T, v);
  return Number.isFinite(debit) ? Math.max(debit, 0) : null;
}

function marketSession(now) {
  const et = etParts(now);
  const open = et.weekday !== 'Sat' && et.weekday !== 'Sun' && et.minutes >= 9 * 60 + 30 && et.minutes < 16 * 60;
  return open ? 'open' : 'closed';
}

function etParts(date) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  let hour = Number(parts.hour);
  if (hour === 24) hour = 0;
  return {
    weekday: parts.weekday,
    ymd: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: hour * 60 + Number(parts.minute),
  };
}

function addDays(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

function daysBetween(a, b) {
  if (!a || !b) return Infinity;
  return Math.abs(Date.parse(a + 'T00:00:00Z') - Date.parse(b + 'T00:00:00Z')) / 86400000;
}

/** Friday of the calendar week that contains `now` in New York. Sat/Sun stay on the Friday that just ended. */
function entryFriday(now) {
  const et = etParts(now);
  const dow = new Date(et.ymd + 'T00:00:00Z').getUTCDay(); // 0 Sun … 5 Fri, because ymd is that civil date
  const delta = dow === 6 ? -1 : dow === 0 ? -2 : 5 - dow;
  return addDays(et.ymd, delta);
}

function expiryFor(entryYmd) {
  return addDays(entryYmd, 7);
}

function inEvalWindow(now) {
  const et = etParts(now);
  return et.weekday === 'Fri' && et.minutes >= EVAL_START_MIN && et.minutes < EVAL_END_MIN;
}

function fridayBeforeClose(now) {
  const et = etParts(now);
  return et.weekday === 'Fri' && et.ymd === entryFriday(now) && et.minutes < EVAL_END_MIN;
}

/** The Friday whose cash session is already over, or null if this week's Friday has not closed yet. */
function closedFriday(now) {
  const et = etParts(now);
  const fri = entryFriday(now);
  if (et.ymd > fri) return fri;
  if (et.ymd === fri && et.minutes >= EVAL_END_MIN) return fri;
  if (et.ymd < fri) return addDays(fri, -7);
  return null;
}

function nextEvaluation(now) {
  if (inEvalWindow(now)) return { state: 'open', at: 'now', label: 'Friday window is open until 16:00 ET' };
  const et = etParts(now);
  const fri = entryFriday(now);
  const upcoming = (et.ymd < fri || (et.ymd === fri && et.minutes < EVAL_START_MIN)) ? fri : addDays(fri, 7);
  return { state: 'scheduled', at: upcoming + 'T15:30:00-05:00', label: upcoming + ' 15:30 ET' };
}

function gateRow(id, label, pass, detail) {
  return { id, label, pass: !!pass, state: pass ? 'ON' : 'OFF', detail };
}

function gates(s, rules = RULES) {
  const sma = s.sma100;
  const spyOk = Number.isFinite(s.spy) && Number.isFinite(sma) && s.spy > sma;
  const vixOk = Number.isFinite(s.vix) && s.vix < rules.vixCap;
  const ratio = Number.isFinite(s.vix) && Number.isFinite(s.vix3m) && s.vix3m > 0 ? s.vix / s.vix3m : NaN;
  const termOk = Number.isFinite(ratio) && ratio < rules.termRatio;
  const rows = [
    gateRow('spy_above_sma100', `SPY > ${rules.smaDays}-day SMA`, spyOk,
      Number.isFinite(s.spy) && Number.isFinite(sma) ? `${fmtPx(s.spy)} vs SMA ${fmtPx(sma)}` : `SPY or ${rules.smaDays}-day SMA unavailable`),
    gateRow('vix_below_cap', `VIX < ${rules.vixCap}`, vixOk, Number.isFinite(s.vix) ? `VIX ${fmtPx(s.vix)}` : 'VIX unavailable'),
    gateRow('term_ratio', `VIX / VIX3M < ${rules.termRatio} (contango)`, termOk,
      Number.isFinite(ratio) ? `VIX ${fmtPx(s.vix)} / VIX3M ${fmtPx(s.vix3m)} = ${ratio.toFixed(3)}` : 'VIX or VIX3M unavailable'),
  ];
  const failures = rows.filter((r) => !r.pass).map((r) => r.label + ' (' + r.detail + ')');
  return { all: rows.every((r) => r.pass), rows, failures };
}

function fmtPx(n) {
  return Number.isFinite(n) ? n.toFixed(2) : '—';
}

function snapshotComplete(s) {
  if (!s) return false;
  if (!Number.isFinite(s.spy) || !Number.isFinite(s.sma100) || !Number.isFinite(s.vix) || !Number.isFinite(s.vix3m)) return false;
  if (daysBetween(s.vixDate, s.asOfDate) > STALE_DAYS) return false;
  if (daysBetween(s.vix3mDate, s.asOfDate) > STALE_DAYS) return false;
  return true;
}

function buildSnapshot({ spyBars, vixBars, vix3mBars, now, lastPrice, sources }) {
  const et = etParts(now);
  const clean = (bars) => (bars || []).filter((b) => b && b.date && Number.isFinite(b.close) && b.close > 0)
    .slice().sort((a, b) => a.date.localeCompare(b.date));
  const spy = clean(spyBars);
  const sessionStillOpen = et.weekday !== 'Sat' && et.weekday !== 'Sun' && et.minutes < EVAL_END_MIN;
  const completed = (sessionStillOpen && spy.length && spy[spy.length - 1].date === et.ymd) ? spy.slice(0, -1) : spy.slice();
  const smaN = (n) => { const x = completed.slice(-n); return x.length >= n ? x.reduce((sum, b) => sum + b.close, 0) / n : null; };
  const sma200 = smaN(200);
  const sma100 = smaN(100);
  const spot = Number(lastPrice) > 0 ? Number(lastPrice) : (spy.length ? spy[spy.length - 1].close : null);
  const vix = latestOnOrBefore(clean(vixBars), et.ymd);
  const vix3m = latestOnOrBefore(clean(vix3mBars), et.ymd);
  const snap = {
    asOf: now.toISOString(),
    asOfDate: et.ymd,
    spy: Number.isFinite(spot) ? spot : null,
    sma200,
    sma100,
    spyDate: completed.length ? completed[completed.length - 1].date : null,
    vix: vix ? vix.close : null,
    vixDate: vix ? vix.date : null,
    vix3m: vix3m ? vix3m.close : null,
    vix3mDate: vix3m ? vix3m.date : null,
    sources: sources || {},
    bars: completed,
  };
  Object.defineProperty(snap, 'vixBars', { value: clean(vixBars), enumerable: false });
  snap.complete = snapshotComplete(snap);
  snap.warnings = [];
  if (!Number.isFinite(snap.sma100)) snap.warnings.push('Need 100 completed SPY sessions for the moving average');
  if (daysBetween(snap.vixDate, et.ymd) > STALE_DAYS) snap.warnings.push('VIX quote is more than 4 days behind');
  if (daysBetween(snap.vix3mDate, et.ymd) > STALE_DAYS) snap.warnings.push('VIX3M quote is more than 4 days behind');
  return snap;
}

function latestOnOrBefore(bars, ymd) {
  let best = null;
  for (const b of bars) if (b.date <= ymd) best = b;
  return best;
}

function closeOn(bars, ymd) {
  const hit = (bars || []).find((b) => b.date === ymd && Number.isFinite(b.close));
  return hit ? hit.close : null;
}

function sizingViews({ account, riskPct, shortK, width, credit }) {
  const wanted = [account, 100000, 140000, 240000].filter((a) => a > 0);
  const seen = new Set();
  const out = [];
  for (const a of wanted) {
    if (seen.has(a)) continue;
    seen.add(a);
    const n = lots(a, riskPct, width, credit);
    out.push({
      account: a,
      configured: a === account,
      riskPct,
      riskBudget: a * riskPct,
      lots: n,
      sized: economics({ shortK, width, credit, n }),
      oneLot: economics({ shortK, width, credit, n: 1 }),
    });
  }
  return out;
}

function payoffTable({ shortK, longK, credit, n, spot }) {
  const qty = Math.max(n | 0, 1);
  const breakeven = shortK - credit;
  const levels = [longK, (longK + shortK) / 2, breakeven, shortK, spot, spot * 0.98, spot * 1.02]
    .filter((x) => Number.isFinite(x) && x > 0);
  const uniq = [];
  for (const lv of levels.sort((a, b) => a - b)) {
    if (!uniq.length || Math.abs(uniq[uniq.length - 1] - lv) > 0.05) uniq.push(lv);
  }
  return uniq.map((level) => ({ spot: level, ...settlementPnl({ shortK, width: shortK - longK, credit, spot: level, n: qty }) }));
}

function paperStats(weeks) {
  const closed = (weeks || []).filter((w) => w.status === 'closed' && w.payload && w.payload.settle && Number.isFinite(w.payload.settle.pnl))
    .slice().sort((a, b) => String(a.week).localeCompare(String(b.week)));
  const pnls = closed.map((w) => w.payload.settle.pnl);
  const wins = pnls.filter((p) => p > 0);
  const losses = pnls.filter((p) => p <= 0);
  let equity = 0, peak = 0, maxDd = 0;
  const curve = [];
  for (let i = 0; i < closed.length; i++) {
    equity += pnls[i];
    peak = Math.max(peak, equity);
    maxDd = Math.min(maxDd, equity - peak);
    curve.push({ week: closed[i].week, pnl: pnls[i], equity });
  }
  const grossWin = wins.reduce((s, p) => s + p, 0);
  const grossLoss = losses.reduce((s, p) => s + p, 0);
  return {
    closed: closed.length,
    wins: wins.length,
    losses: losses.length,
    winRate: closed.length ? wins.length / closed.length : null,
    profitFactor: grossLoss < 0 ? grossWin / -grossLoss : (grossWin > 0 ? null : null),
    cumulativePnl: equity,
    maxDrawdown: maxDd,
    avgWin: wins.length ? grossWin / wins.length : 0,
    avgLoss: losses.length ? grossLoss / losses.length : 0,
    curve,
  };
}

function heartbeatLevel(last, now, extra = {}) {
  if (!last || !last.ts) return 'red';
  const age = now - Number(last.ts);
  const dbOk = last.db_ok !== 0 && last.db_ok !== false;
  const healthOk = last.health_ok !== 0 && last.health_ok !== false;
  const restarted = last.restart_triggered === 1 || last.restart_triggered === true;
  if (!dbOk || age > 15 * 60 * 1000) return 'red';
  if ((extra.consecutiveHealthFails || 0) >= 3 || restarted) return 'red';
  if (!healthOk || last.stale_gap || last.error || age > 8 * 60 * 1000) return 'amber';
  return 'green';
}

function shouldRestart({ consecutiveFails, lastRestartAt, now, threshold = 3, cooldownMs = 30 * 60 * 1000, configured }) {
  if (!configured) return { trigger: false, reason: 'unconfigured' };
  if (!(consecutiveFails >= threshold)) return { trigger: false, reason: 'below-threshold' };
  if (lastRestartAt && now - lastRestartAt < cooldownMs) return { trigger: false, reason: 'cooldown' };
  return { trigger: true, reason: 'health-failed' };
}

function consecutiveHealthFails(recentNewestFirst, thisOk) {
  if (thisOk) return 0;
  let n = 1;
  for (const row of recentNewestFirst || []) {
    const ok = row.health_ok !== 0 && row.health_ok !== false;
    if (ok) break;
    n += 1;
  }
  return n;
}

/** v2 early exit: first completed session after entry and before expiry whose close is under the short strike. */
function earlyExitBar(bars, { week, expiry, shortK }) {
  for (const b of bars || []) {
    if (b.date > week && b.date < expiry && Number.isFinite(b.close) && b.close < shortK) return b;
  }
  return null;
}

/** P&L of closing early: buy back the spread at `debit` per share, plus round-trip commissions. */
function earlyExitPnl({ credit, debit, n }) {
  const qty = Math.max(0, n | 0);
  const gross = (credit - debit) * 100 * qty;
  const commission = commissionFor(qty) * 2;
  return { debit, perShare: credit - debit, gross, commission, pnl: gross - commission };
}

/**
 * Early-exit suggestion for an open spread (v2 rule: buy back at the close of any day before expiry
 * when SPY closes below the short strike). Levels: ok, watch (within 0.5% of the short strike),
 * exit (SPY below the short strike now: exit at today's close if it stays there), settle (expiry day).
 */
function earlyExitAdvice({ spy, shortK, expiry, now = new Date() }) {
  if (!Number.isFinite(spy) || !Number.isFinite(shortK)) return { level: 'unknown', text: 'Waiting for a SPY price.' };
  const et = etParts(now);
  const distance = spy - shortK;
  const distancePct = distance / shortK * 100;
  const closeIst = '3:50–4:00 PM ET (2:20–2:30 AM IST)';
  const base = { trigger: shortK, distance, distancePct };
  if (expiry && et.ymd >= expiry) {
    return { ...base, level: 'settle', text: `Expiry day: the spread settles at today's close. ${distance < 0 ? 'SPY is below the short strike; close it before the bell to avoid assignment.' : 'No action needed if SPY stays above ' + shortK + '.'}` };
  }
  const session = marketSession(now);
  if (distance < 0) {
    const late = session === 'open' && et.minutes >= 15 * 60 + 45;
    return { ...base, level: 'exit', text: late
      ? `EXIT NOW: SPY ${spy.toFixed(2)} is below the ${shortK} short strike into the close. Buy back the spread before 4:00 PM ET.`
      : `EXIT SIGNAL: SPY ${spy.toFixed(2)} is below the ${shortK} short strike. Rule: if SPY is still below ${shortK} at ${closeIst}, buy back the spread at the close.` };
  }
  if (distancePct < 0.5) {
    return { ...base, level: 'watch', text: `WATCH: SPY is only ${distance.toFixed(2)} (${distancePct.toFixed(2)}%) above the ${shortK} short strike. Exit at the close if it closes below ${shortK}.` };
  }
  return { ...base, level: 'ok', text: `OK: SPY is ${distance.toFixed(2)} (${distancePct.toFixed(2)}%) above the ${shortK} short strike. Early exit triggers only on a close below ${shortK}.` };
}

/** OCC option symbol, e.g. SPY261211P00712000. */
function occSymbol(root, expiryYmd, type, strike) {
  const [y, m, d] = expiryYmd.split('-');
  return `${root}${y.slice(2)}${m}${d}${type}${String(Math.round(strike * 1000)).padStart(8, '0')}`;
}

const ML_FEATURES = ['vix', 'term_ratio', 'spy_vs_sma100', 'spy_vs_sma200', 'ret5', 'ret20', 'rv20', 'vrp', 'credit_to_width'];

/** Same features as data/box/ml_seed.csv, computed from a snapshot at decision time. */
function mlFeatures(snap, strike, credit) {
  const bars = snap.bars || [];
  const closes = bars.map((b) => b.close);
  const spot = snap.spy;
  const n = closes.length;
  const back = (k) => (n >= k ? closes[n - k] : NaN);
  let rv20 = NaN;
  if (n >= 21) {
    const r = []; for (let i = n - 20; i < n; i++) r.push(Math.log(closes[i] / closes[i - 1]));
    const mu = r.reduce((a, b) => a + b, 0) / r.length;
    rv20 = Math.sqrt(r.reduce((a, b) => a + (b - mu) ** 2, 0) / (r.length - 1) * 252) * 100;
  }
  const f = {
    vix: snap.vix, term_ratio: snap.vix / snap.vix3m, spy_vs_sma100: spot / snap.sma100 - 1, spy_vs_sma200: spot / snap.sma200 - 1,
    ret5: spot / back(5) - 1, ret20: spot / back(20) - 1, rv20, vrp: snap.vix - rv20,
    credit_to_width: strike && credit ? credit / strike.width : NaN,
  };
  for (const k of ML_FEATURES) if (!Number.isFinite(f[k])) return null;
  return f;
}

/** Rule outcome for an ML row once its expiry has passed: early exit on a close under the short strike, else settle. */
function ruleOutcome({ week, expiry, shortK, longK, credit }, spyBars, vixBars) {
  const after = (spyBars || []).filter((b) => b.date > week && b.date <= expiry);
  const last = after[after.length - 1];
  if (!last || last.date < expiry && !(spyBars || []).some((b) => b.date > expiry)) return null;
  const width = shortK - longK;
  const maxLoss = width - credit;
  for (let i = 0; i < after.length - 1; i++) {
    const b = after[i];
    if (b.close < shortK) {
      const v = latestOnOrBefore(vixBars || [], b.date);
      const T = (after.length - 1 - i) / 252;
      const debit = modelMarkDebit(b.close, v ? v.close : 20, shortK, longK, T);
      const pnl = credit - debit - 0.10;
      return { win: pnl > 0, r: pnl / maxLoss, exit: 'early', date: b.date };
    }
  }
  const pnl = credit - Math.min(Math.max(shortK - last.close, 0), width);
  return { win: pnl > 0, r: pnl / maxLoss, exit: 'expiry', date: last.date };
}

function backtestEquity(trades, scale = 0.5) {
  let equity = 1, peak = 1, maxDd = 0;
  let wins = 0, losses = 0, grossWin = 0, grossLoss = 0;
  const curve = [];
  for (const t of trades) {
    const ret = (Number(t.ret_pct) / 100) * scale;
    if (!Number.isFinite(ret)) continue;
    equity *= 1 + ret;
    peak = Math.max(peak, equity);
    const dd = equity / peak - 1;
    maxDd = Math.min(maxDd, dd);
    if (ret > 0) { wins += 1; grossWin += ret; } else { losses += 1; grossLoss += ret; }
    curve.push({ date: t.exit, equity, dd });
  }
  const n = wins + losses;
  return {
    trades: n,
    winRate: n ? wins / n : null,
    profitFactor: grossLoss < 0 ? grossWin / -grossLoss : null,
    avgWinPct: wins ? (grossWin / wins) * 100 : 0,
    avgLossPct: losses ? (grossLoss / losses) * 100 : 0,
    maxDdPct: maxDd * 100,
    curve,
  };
}

module.exports = {
  COMMISSION, LEGS, EVAL_START_MIN, EVAL_END_MIN, HEARTBEAT_MS, STALE_DAYS, RISK_NOTE, RULES, earlyExitBar, earlyExitPnl, earlyExitAdvice, occSymbol, ML_FEATURES, mlFeatures, ruleOutcome,
  normCdf, bsPut, weeklySigma, strikes, commissionFor, lots, economics, settlementPnl, marketSession,
  chainCredit, modelCredit, modelMarkDebit, etParts, addDays, daysBetween, entryFriday, expiryFor,
  inEvalWindow, fridayBeforeClose, closedFriday, nextEvaluation, gates, snapshotComplete, buildSnapshot,
  closeOn, sizingViews, payoffTable, paperStats, heartbeatLevel, shouldRestart, consecutiveHealthFails,
  backtestEquity,
};
