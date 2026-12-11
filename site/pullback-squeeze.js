(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (n, d = 2) => Number.isFinite(+n) && n !== null ? (+n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '—';
  const usd = (n) => Number.isFinite(+n) && n !== null ? ((n < 0 ? '−$' : '$') + Math.abs(+n).toLocaleString('en-US', { maximumFractionDigits: 0 })) : '—';
  const pct = (n, d = 1) => Number.isFinite(+n) && n !== null ? ((n > 0 ? '+' : '') + num(n, d) + '%') : '—';
  const rate = (x, d = 1) => Number.isFinite(+x) && x !== null ? num(x * 100, d) + '%' : '—';
  const cls = (n) => n > 0 ? 'pos' : n < 0 ? 'neg' : '';

  async function api(path, opts) {
    const r = await fetch(path, { credentials: 'same-origin', headers: { 'content-type': 'application/json' }, ...opts });
    if (r.status === 401) { location.replace(location.pathname); throw new Error('login'); }
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || ('HTTP ' + r.status));
    return body;
  }
  function kpis(el, items) {
    el.innerHTML = items.map((it) => `<article class="kpi"><div class="k">${esc(it.k)}</div><div class="v ${it.c || ''}">${esc(it.v)}</div>${it.d ? `<div class="d">${esc(it.d)}</div>` : ''}</article>`).join('');
  }
  function render(d) {
    $('note').textContent = d.note || '';
    const lr = d.lastRun || {};
    const when = lr.at ? new Date(lr.at).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' ET' : 'never';
    const w = d.watch || {};
    kpis($('status'), [
      { k: 'Last cycle', v: when, d: lr.owner ? 'from ' + lr.owner : '', c: lr.error ? 'neg' : 'pos' },
      { k: 'Data as of', v: (lr.dataAsOf || w.dataAsOf || '—'), d: 'last completed session' },
      { k: 'Sources', v: Object.entries(w.sources || lr.sources || {}).map(([k, v]) => k + ' ' + v).join(', ') || '—' },
      { k: 'Database', v: d.durable ? 'durable' : 'local only', c: d.durable ? 'pos' : 'neg' },
      { k: 'Last error', v: lr.error || (d.lastError && d.lastError.message) || 'none', c: lr.error ? 'neg' : 'pos' },
    ]);
    $('statusNote').textContent = 'Runs every 5 minutes with the Contango Shield worker and the cron watchdog. It only uses completed daily bars, so after any downtime the next cycle catches up on fills, stops and exits by itself.' +
      (lr.errors && lr.errors.length ? ' Warnings: ' + lr.errors.join('; ') : '');

    const r = d.rules || {};
    const br = (d.backtest && d.backtest.rules) || {};
    $('rules').innerHTML = [
      'Checked once a week, on the Friday close.',
      'Trend: ' + (br.trend || '50-day > 200-day and close > 200-day'),
      'Pullback: ' + (br.pullback || '20-day < 50-day'),
      'Squeeze: ' + (br.squeeze || "range narrower than last week's"),
      'Strong close: Friday close in the top ' + Math.round((1 - (r.closeStrength || 0.8)) * 100) + '% of the week',
      'Market: ' + (br.regime || 'QQQ above its 50-day average'),
      'Buy at Monday open, ' + usd(r.positionUsd) + ' each, at most ' + (r.maxNames || 8) + ' names (tightest range first)',
      'Stop ' + Math.round((r.stopPct || 0.08) * 100) + '% below entry, checked on daily lows. Otherwise sell at Friday close.',
    ].map((t) => `<li>${esc(t)}</li>`).join('');

    const open = d.open || [];
    $('open').innerHTML = '<thead><tr><th>Stock</th><th>Signal week</th><th>Status</th><th class="num">Entry</th><th class="num">Stop</th><th class="num">Last</th><th class="num">Unrealized</th><th class="num">ML</th></tr></thead><tbody>' +
      (open.length ? open.map((p) => `<tr><td class="mono">${esc(p.tkr)}</td><td class="mono">${esc(p.week)}</td><td>${esc(p.status === 'pending' ? 'buys at next open' : 'open since ' + p.entryDate)}</td><td class="num">${esc(num(p.entry))}</td><td class="num">${esc(num(p.stop))}</td><td class="num">${esc(num(p.last))}</td><td class="num ${cls(p.unrealized)}">${esc(usd(p.unrealized))}</td><td class="num">${p.ml != null ? esc(rate(p.ml, 0)) : '—'}</td></tr>`).join('') : '<tr><td colspan="8" class="muted">Nothing open. The next scan runs after the Friday close.</td></tr>') + '</tbody>';

    const st = d.stats || {};
    kpis($('stats'), [
      { k: 'Closed trades', v: String(st.closed || 0), d: (st.stops || 0) + ' stopped' },
      { k: 'Win rate', v: st.closed ? rate(st.winRate) : '—' },
      { k: 'Profit factor', v: st.profitFactor != null ? num(st.profitFactor, 2) : '—' },
      { k: 'P&L', v: usd(st.pnl || 0), c: cls(st.pnl) },
      { k: 'Max drawdown', v: pct(st.maxDdPct || 0, 1), c: 'neg', d: 'on $240k' },
    ]);

    if (w.error) { $('watch').innerHTML = `<tbody><tr><td class="neg">${esc(w.error)}</td></tr></tbody>`; }
    else {
      $('wlWeek').textContent = w.week ? 'signals from the week ending ' + w.week : '';
      const mk = w.market || {};
      $('wlMarket').textContent = 'QQQ ' + num(mk.qqq) + ' vs 50-day ' + num(mk.qqq50) + ' → market gate ' + (mk.q_above50 ? 'ON' : 'OFF') + ' · VIX ' + num(mk.vix) +
        (Object.keys(w.errors || {}).length ? ' · no data for ' + Object.keys(w.errors).join(', ') : '');
      const labels = { trend: 'Trend', pullback: 'Pullback', squeeze: 'Squeeze', close: 'Close', regime: 'Market' };
      const rows = w.rows || [];
      const tick = (b) => (b ? '<span class="gate on">✓</span>' : '<span class="gate off">✗</span>');
      $('watch').innerHTML = `<thead><tr><th>Stock</th>${Object.values(labels).map((l) => `<th>${l}</th>`).join('')}<th class="num">Close</th><th class="num">Close in range</th><th class="num">Range vs 10-wk</th><th class="num">vs 50-day</th><th class="num">RSI</th><th class="num">ML</th><th>Signal</th></tr></thead><tbody>` +
        (rows.length ? rows.map((x) => `<tr><td class="mono">${esc(x.tkr)}</td>${x.tests.map((t) => `<td>${tick(t.pass)}</td>`).join('')}<td class="num">${esc(num(x.close))}</td><td class="num">${esc(rate(x.clpos, 0))}</td><td class="num">${esc(num(x.rng_rel, 2))}</td><td class="num ${cls(x.pb)}">${esc(pct(x.pb * 100, 1))}</td><td class="num">${esc(num(x.rsi, 0))}</td><td class="num">${x.ml != null ? esc(rate(x.ml, 0)) : '—'}</td><td class="gate ${x.pass ? 'on' : 'off'}">${x.pass ? 'BUY Monday open' : x.passed + '/5'}</td></tr>`).join('') : '<tr><td colspan="13" class="muted">No stocks in an uptrend this week.</td></tr>') + '</tbody>';
    }

    const closed = d.closed || [];
    $('closed').innerHTML = '<thead><tr><th>Stock</th><th>Bought</th><th class="num">Entry</th><th>Sold</th><th class="num">Exit</th><th>Why</th><th class="num">Return</th><th class="num">P&L</th></tr></thead><tbody>' +
      (closed.length ? closed.map((c) => `<tr><td class="mono">${esc(c.tkr)}</td><td class="mono">${esc(c.entryDate)}</td><td class="num">${esc(num(c.entry))}</td><td class="mono">${esc(c.exitDate)}</td><td class="num">${esc(num(c.exit))}</td><td>${esc(c.reason)}</td><td class="num ${cls(c.retPct)}">${esc(pct(c.retPct, 2))}</td><td class="num ${cls(c.pnl)}">${esc(usd(c.pnl))}</td></tr>`).join('') : '<tr><td colspan="8" class="muted">No closed paper trades yet.</td></tr>') + '</tbody>';

    const mlv = d.ml || {};
    const mt = (mlv.model && mlv.model.test) || {};
    kpis($('mlKpis'), [
      { k: 'Mode', v: mlv.eligible ? 'eligible' : 'shadow', d: 'never changes a paper trade' },
      { k: 'Rows logged live', v: String(mlv.logged ?? '—'), d: (mlv.labeled ?? 0) + ' labeled' },
      { k: 'Training rows', v: mlv.model ? String(mlv.model.rows) : '—', d: mlv.model ? mlv.model.seedRows + ' backtest + ' + mlv.model.liveRows + ' live' : 'trains once a day' },
      { k: 'Out-of-sample AUC', v: mt.auc != null ? num(mt.auc, 3) : '—', d: mt.from ? mt.from + ' – ' + mt.to : '0.5 = no skill' },
      { k: 'Top vs bottom half', v: mt.topHalfOutcome != null ? pct(mt.topHalfOutcome * 100, 2) + ' / ' + pct(mt.bottomHalfOutcome * 100, 2) : '—', d: 'avg weekly return' },
    ]);
    $('mlNote').textContent = mlv.error || mlv.note || '';
    const wts = (mlv.model && mlv.model.weights) || {};
    $('mlWeights').innerHTML = Object.keys(wts).length ? '<thead><tr><th>Feature</th><th class="num">Weight (standardized)</th></tr></thead><tbody>' +
      Object.entries(wts).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).map(([k, v]) => `<tr><td class="mono">${esc(k)}</td><td class="num ${cls(v)}">${esc(num(v, 3))}</td></tr>`).join('') + '</tbody>' : '';
  }

  async function load(fresh) {
    try { render(await api('/api/pullback-squeeze' + (fresh ? '?fresh=1' : ''))); }
    catch (e) { if (e.message !== 'login') $('runMsg').textContent = e.message; }
  }
  $('runBtn').addEventListener('click', async () => {
    $('runMsg').textContent = 'Running… (loads about 80 price histories)';
    try {
      const r = await api('/api/pullback-squeeze/run', { method: 'POST', body: '{}' });
      $('runMsg').textContent = r.skipped ? 'Another cycle is running.' : `Booked ${r.booked}, filled ${r.filled}, closed ${r.closed}, logged ${r.logged}, labeled ${r.labeled}.`;
      await load(false);
    } catch (e) { if (e.message !== 'login') $('runMsg').textContent = e.message; }
  });
  load(false);
  setInterval(() => { if (!document.hidden) load(false); }, 15000);
})();
