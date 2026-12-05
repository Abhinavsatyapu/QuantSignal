(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let settingsDirty = false;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (n, d = 2) => Number.isFinite(+n) ? (+n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '—';
  const usd = (n) => Number.isFinite(+n) ? ((n < 0 ? '−$' : '$') + Math.abs(+n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })) : '—';
  const pct = (n, d = 1) => Number.isFinite(+n) ? ((n > 0 ? '+' : '') + num(n, d) + '%') : '—';
  const cls = (n) => n > 0 ? 'pos' : n < 0 ? 'neg' : '';

  async function api(path, opts) {
    const r = await fetch(path, { credentials: 'same-origin', headers: { 'content-type': 'application/json' }, ...opts });
    if (r.status === 401) { location.replace('/login?next=' + encodeURIComponent(location.pathname)); throw new Error('login'); }
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || ('HTTP ' + r.status));
    return body;
  }

  function pill(level, text) {
    $('hbPill').className = 'hb ' + (level || 'red');
    $('hbText').textContent = text;
  }

  function kpis(el, items) {
    el.innerHTML = items.map((it) => `<article class="kpi"><div class="k">${esc(it.k)}</div><div class="v ${it.c || ''}">${esc(it.v)}</div>${it.d ? `<div class="d">${esc(it.d)}</div>` : ''}</article>`).join('');
  }

  function drawEquity(points) {
    const host = $('eq');
    if (!points || points.length < 2) { host.innerHTML = '<p class="muted" style="padding:12px">No curve.</p>'; return; }
    const w = 760, h = 220, pad = 28;
    const ys = points.map((p) => p.equity);
    let min = Math.min(...ys), max = Math.max(...ys);
    if (min === max) { min -= 0.01; max += 0.01; }
    const x = (i) => pad + (i / (points.length - 1)) * (w - pad * 2);
    const y = (v) => pad + (1 - (v - min) / (max - min)) * (h - pad * 2);
    const d = points.map((p, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(p.equity).toFixed(1)).join(' ');
    const last = points[points.length - 1];
    host.innerHTML = `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Equity from ${esc(points[0].date)} to ${esc(last.date)}, ending at ${esc(last.equity.toFixed(3))}">
      <title>Compounded 2% risk equity ${esc(points[0].date)} to ${esc(last.date)}</title>
      <path d="${d}" fill="none" stroke="#5b9dff" stroke-width="2"/>
      <text x="${pad}" y="16" fill="#7f8eab" font-size="11">${esc(min.toFixed(3))}</text>
      <text x="${pad}" y="${h - 8}" fill="#7f8eab" font-size="11">${esc(points[0].date)}</text>
      <text x="${w - 120}" y="${h - 8}" fill="#7f8eab" font-size="11">${esc(last.date)} · ${esc(last.equity.toFixed(3))}</text>
    </svg>`;
  }

  function render(data) {
    $('riskNote').textContent = data.riskNote || '';
    const hb = data.heartbeat || {};
    const level = hb.level || 'red';
    const when = hb.lastAt ? new Date(hb.lastAt).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' ET' : 'never';
    pill(level, (level === 'green' ? 'Heartbeat OK' : level === 'amber' ? 'Heartbeat delayed' : 'Heartbeat down') + ' · ' + when);
    kpis($('hbKpis'), [
      { k: 'Last heartbeat', v: when, d: hb.owner ? 'from ' + hb.owner : 'no row yet' },
      { k: 'Web /health', v: hb.healthOk == null ? '—' : hb.healthOk ? 'up' : 'down', c: hb.healthOk ? 'pos' : 'neg' },
      { k: 'Database', v: data.durable ? 'durable' : 'local only', d: data.backend || '', c: data.durable ? 'pos' : 'neg' },
      { k: 'Next evaluation', v: (data.nextEvaluation && data.nextEvaluation.label) || '—', d: '15:25–16:00 ET Friday' },
      { k: 'Next settlement', v: data.nextSettlement || 'no open spread' },
      { k: 'Last error', v: hb.error ? 'see below' : 'none', c: hb.error ? 'neg' : 'pos', d: hb.error || '' },
    ]);
    const sch = data.scheduler || {};
    $('hbSched').textContent = [sch.heartbeat, sch.evaluation, sch.earlyExit, sch.settlement, sch.ml].filter(Boolean).join(' ');

    const g = data.gates;
    $('gates').innerHTML = '<thead><tr><th>Gate</th><th>Reading</th><th>State</th></tr></thead><tbody>' +
      ((g && g.rows) || []).map((r) => `<tr><td>${esc(r.label)}</td><td class="num">${esc(r.detail)}</td><td class="gate ${r.pass ? 'on' : 'off'}">${esc(r.state)}</td></tr>`).join('') +
      (!g ? '<tr><td colspan="3" class="muted">Quotes are not in yet.</td></tr>' : '') + '</tbody>';

    const p = data.proposal || {};
    if (p.error) {
      $('proposal').innerHTML = `<p class="neg">${esc(p.error)}</p>`;
    } else if (!p.shortK) {
      $('proposal').innerHTML = `<p class="muted">${esc(p.reason || 'Waiting for SPY, VIX, and VIX3M.')}</p>`;
    } else {
      const src = p.creditSource || '—';
      const live = src && src !== 'model';
      $('proposal').innerHTML = `<p><strong>${esc(p.action === 'open' ? 'Would open' : p.action === 'skip' ? 'No trade' : 'Preview')}</strong> ${p.reason ? '· ' + esc(p.reason) : ''}</p>
        <p>Sell ${esc(p.shortK)} put / buy ${esc(p.longK)} put, expiry <span class="mono">${esc(p.expiry)}</span>. Width ${esc(num(p.width, 0))} points. 1σ move ${esc(num(p.sigma))}.</p>
        <p>Credit <span class="mono">${esc(num(p.credit))}</span> <span class="src ${live ? 'live' : 'model'}">${esc(src)}</span>
        ${p.quotes && p.quotes.short ? ` · short ${esc(num(p.quotes.short.bid))}/${esc(num(p.quotes.short.ask))} long ${esc(num(p.quotes.long.bid))}/${esc(num(p.quotes.long.ask))}` : ''}</p>
        <p>Lots ${esc(p.lots)} · max loss ${esc(usd(p.economics && p.economics.maxLossAfterFees))} · max profit ${esc(usd(p.economics && p.economics.maxProfit))} · breakeven SPY ${esc(num(p.economics && p.economics.breakeven))}</p>
        <p class="muted" style="font-size:12px">Max loss before the $${(0.65).toFixed(2)} × 2 leg settlement fee is ${esc(usd(p.economics && p.economics.maxLoss))}. Breakeven is the short strike minus the credit.</p>`;
    }

    const views = (p.views || []);
    $('sizes').innerHTML = '<thead><tr><th>Account</th><th class="num">Risk budget</th><th class="num">Lots</th><th class="num">Max loss</th><th class="num">Max profit</th><th class="num">1-lot max loss</th><th class="num">1-lot as % </th></tr></thead><tbody>' +
      (views.length ? views.map((v) => `<tr><td>${esc(usd(v.account).replace('−', ''))}${v.configured ? ' · this account' : ''}</td><td class="num">${esc(usd(v.riskBudget))}</td><td class="num">${esc(v.lots)}</td><td class="num">${esc(usd(v.sized.maxLossAfterFees))}</td><td class="num">${esc(usd(v.sized.maxProfit))}</td><td class="num">${esc(usd(v.oneLot.maxLossAfterFees))}</td><td class="num">${esc(pct(v.oneLot.maxLoss / v.account * 100, 2))}</td></tr>`).join('') : '<tr><td colspan="7" class="muted">Sizing appears once a credit is known.</td></tr>') + '</tbody>';

    const rows = p.payoff || [];
    $('payoff').innerHTML = '<thead><tr><th class="num">SPY</th><th class="num">Intrinsic</th><th class="num">P&L</th></tr></thead><tbody>' +
      (rows.length ? rows.map((r) => `<tr><td class="num">${esc(num(r.spot))}</td><td class="num">${esc(num(r.intrinsic))}</td><td class="num ${cls(r.pnl)}">${esc(usd(r.pnl))}</td></tr>`).join('') : '<tr><td colspan="3" class="muted">No payoff yet.</td></tr>') + '</tbody>';

    const open = data.open;
    if (!open) $('open').innerHTML = '<p class="muted">No open paper spread.</p>';
    else {
      const op = open.payload || {};
      const m = data.mtm || {};
      $('open').innerHTML = `<p>Week ${esc(open.week)} · short ${esc(op.shortK)} / long ${esc(op.longK)} · expiry ${esc(op.expiry)} · ${esc(op.lots)} lots · entry credit ${esc(num(op.credit))} <span class="src ${op.creditSource === 'model' ? 'model' : 'live'}">${esc(op.creditSource || '')}</span></p>
        <p>Mark ${m.error ? esc(m.error) : esc(usd(m.unrealized)) + ' · debit ' + esc(num(m.debit)) + ' · ' + esc(m.source || '') + (m.spot ? ' · SPY ' + esc(num(m.spot)) : '')}</p>`;
    }

    const st = data.stats || {};
    kpis($('stats'), [
      { k: 'Cumulative P&L', v: usd(st.cumulativePnl || 0), c: cls(st.cumulativePnl) },
      { k: 'Win rate', v: st.closed ? pct((st.winRate || 0) * 100, 1) : '—', d: (st.closed || 0) + ' closed' },
      { k: 'Profit factor', v: st.profitFactor == null ? '—' : num(st.profitFactor, 2) },
      { k: 'Max drawdown', v: usd(st.maxDrawdown || 0), c: 'neg' },
    ]);
    const weeks = data.weeks || [];
    const chrono = weeks.slice().sort((a, b) => String(a.week).localeCompare(String(b.week)));
    let run = 0; const cum = {};
    for (const w of chrono) {
      if (w.status === 'closed' && w.payload && w.payload.settle) run += w.payload.settle.pnl;
      cum[w.week] = run;
    }
    $('log').innerHTML = '<thead><tr><th>Week</th><th>Status</th><th>Structure</th><th>Credit</th><th class="num">P&L</th><th class="num">Cumulative</th><th>Note</th></tr></thead><tbody>' +
      (weeks.length ? weeks.map((w) => {
        const pld = w.payload || {};
        const pnl = pld.settle ? pld.settle.pnl : null;
        const structure = pld.shortK ? `${pld.shortK}/${pld.longK} × ${pld.lots || 0}${pld.settle && pld.settle.early ? ' · early exit' : ''}` : '—';
        return `<tr><td class="mono">${esc(w.week)}</td><td>${esc(w.status)}</td><td class="mono">${esc(structure)}</td><td>${esc(pld.creditSource || '—')} ${pld.credit != null ? esc(num(pld.credit)) : ''}</td><td class="num ${cls(pnl)}">${pnl == null ? '—' : esc(usd(pnl))}</td><td class="num ${cls(cum[w.week])}">${esc(usd(cum[w.week] || 0))}</td><td>${esc(w.reason || pld.reason || '')}</td></tr>`;
      }).join('') : '<tr><td colspan="7" class="muted">No paper decisions yet.</td></tr>') + '</tbody>';

    const bt = data.backtest || {};
    kpis($('bt'), [
      { k: 'Trades', v: String(bt.trades || '—'), d: (bt.first || '') + ' – ' + (bt.last || '') },
      { k: 'Win rate', v: pct((bt.winRate || 0) * 100, 1) },
      { k: 'Profit factor', v: bt.profitFactor != null ? num(bt.profitFactor, 2) : '—' },
      { k: 'Max DD', v: pct(bt.maxDdPct, 1), c: 'neg', d: 'weekly closes, 2% risk' },
      { k: 'Avg win', v: pct(bt.avgWinPct, 2), c: 'pos' },
      { k: 'Avg loss', v: pct(bt.avgLossPct, 2), c: 'neg' },
    ]);
    drawEquity(bt.curve || []);
    $('btNote').textContent = bt.curveNote || '';
    const row = (b, extra) => b ? `<tr><td>${esc(b.label)}${extra || ''}</td><td class="num">${esc(b.trades)}</td><td class="num">${esc(pct((b.winRate || 0) * 100, 1))}</td><td class="num">${esc(num(b.profitFactor, 2))}</td><td class="num neg">${esc(pct(b.maxDdPct, 1))}</td><td class="num neg">${esc(pct(b.worstWeekPct, 2))}</td><td class="num">${esc(pct(b.cagrPct, 2))}</td><td class="num">${b.test ? esc(num(b.test.pf, 2)) + ' / ' + esc(pct(b.test['dd%'], 1)) : '—'}</td></tr>` : '';
    $('btCompare').innerHTML = '<thead><tr><th>Version</th><th class="num">Trades</th><th class="num">Win</th><th class="num">Profit factor</th><th class="num">Max DD</th><th class="num">Worst week</th><th class="num">Per year</th><th class="num">2018–26 PF / DD (unseen)</th></tr></thead><tbody>' +
      row(bt.v2, ' · <span class="gate on">ACTIVE</span>') + row(bt.v2Skew) + row(bt.v1) +
      (bt.grokReported ? `<tr><td>Earlier report (no costs)</td><td class="num">${esc(bt.grokReported.trades)}</td><td class="num">${esc(pct(bt.grokReported.winRate * 100, 1))}</td><td class="num">${esc(num(bt.grokReported.profitFactor, 2))}</td><td class="num neg">${esc(pct(bt.grokReported.maxDdPct, 1))}</td><td class="num">—</td><td class="num">—</td><td class="num">—</td></tr>` : '') + '</tbody>';
    $('btMethod').textContent = bt.method || '';
    const yrs = (bt.v2 && bt.v2.years) || [];
    $('btYears').innerHTML = '<thead><tr><th>Year</th><th class="num">Trades</th><th class="num">Win</th><th class="num">Return</th></tr></thead><tbody>' +
      yrs.map((y) => `<tr><td>${esc(y.year)}</td><td class="num">${esc(y.trades)}</td><td class="num">${esc(pct(y.win * 100, 0))}</td><td class="num ${cls(y.retPct)}">${esc(pct(y.retPct, 2))}</td></tr>`).join('') + '</tbody>';

    const mlv = data.ml || {};
    const mt = (mlv.model && mlv.model.test) || {};
    kpis($('mlKpis'), [
      { k: 'Mode', v: mlv.eligible ? 'eligible' : 'shadow', d: 'never changes a paper trade' },
      { k: 'Rows logged live', v: String(mlv.logged ?? '—'), d: (mlv.labeled ?? 0) + ' labeled' },
      { k: 'Training rows', v: mlv.model ? String(mlv.model.rows) : '—', d: mlv.model ? mlv.model.seedRows + ' backtest + ' + mlv.model.liveRows + ' live' : 'trains once a day' },
      { k: 'Out-of-sample AUC', v: mt.auc != null ? num(mt.auc, 3) : '—', d: mt.from ? mt.from + ' – ' + mt.to : '' },
      { k: 'Top vs bottom half', v: mt.topHalfOutcome != null ? num(mt.topHalfOutcome, 3) + ' / ' + num(mt.bottomHalfOutcome, 3) : '—', d: 'avg R per trade' },
      { k: 'This week score', v: mlv.currentScore != null ? pct(mlv.currentScore * 100, 0) : '—', d: 'chance of a winning week' },
    ]);
    $('mlNote').textContent = mlv.error || mlv.note || '';
    const wts = (mlv.model && mlv.model.weights) || {};
    $('mlWeights').innerHTML = Object.keys(wts).length ? '<thead><tr><th>Feature</th><th class="num">Weight (standardized)</th></tr></thead><tbody>' +
      Object.entries(wts).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).map(([k, v]) => `<tr><td class="mono">${esc(k)}</td><td class="num ${cls(v)}">${esc(num(v, 3))}</td></tr>`).join('') + '</tbody>' : '';
    const form = $('settings');
    if (data.settings && !settingsDirty && !form.contains(document.activeElement)) {
      form.account.value = data.settings.account;
      form.riskPercent.value = (data.settings.riskPct * 100).toFixed(2).replace(/\.00$/, '');
    }
  }

  async function load(fresh) {
    try { render(await api('/api/contango-shield' + (fresh ? '?fresh=1' : ''))); }
    catch (e) { if (e.message !== 'login') $('settingsMsg').textContent = e.message; }
  }

  $('settings').addEventListener('input', () => { settingsDirty = true; });
  $('settings').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const fd = new FormData(ev.target);
    try {
      await api('/api/contango-shield/settings', { method: 'POST', body: JSON.stringify({ account: Number(fd.get('account')), riskPercent: Number(fd.get('riskPercent')) }) });
      settingsDirty = false;
      $('settingsMsg').textContent = 'Saved';
      await load(true);
    } catch (e) { if (e.message !== 'login') $('settingsMsg').textContent = e.message; }
  });
  $('evalBtn').addEventListener('click', async () => {
    if (!confirm('Log this Friday’s paper decision once? A second click will not add another row.')) return;
    $('settingsMsg').textContent = 'Evaluating…';
    try {
      const out = await api('/api/contango-shield/evaluate', { method: 'POST', body: '{}' });
      $('settingsMsg').textContent = out.alreadyLogged ? 'This Friday is already logged.' : out.logged ? 'Logged.' : (out.reason || out.error || 'Nothing logged.');
      await load(true);
    } catch (e) { if (e.message !== 'login') $('settingsMsg').textContent = e.message; }
  });
  $('refreshBtn').addEventListener('click', () => load(true));
  load(false);
  setInterval(() => { if (!document.hidden) load(false); }, 30000);

  function applyLive(d) {
    const bits = [];
    if (d.market === 'closed') bits.push('market closed');
    if (d.stale) bits.push('delayed/stale ' + (d.staleSec != null ? d.staleSec + 's' : ''));
    else if (d.spySource) bits.push(d.spySource);
    const badge = $('liveBadge');
    if (badge) { badge.textContent = bits.join(' · '); badge.className = 'src ' + (d.stale || d.market === 'closed' ? 'model' : 'live'); }
    const g = d.gates;
    if (g && g.rows) {
      $('gates').innerHTML = '<thead><tr><th>Gate</th><th>Reading</th><th>State</th></tr></thead><tbody>' +
        g.rows.map((r) => `<tr><td>${esc(r.label)}</td><td class="num">${esc(r.detail)}</td><td class="gate ${r.pass ? 'on' : 'off'}">${esc(r.state)}</td></tr>`).join('') + '</tbody>';
    }
    const s = d.strikes;
    $('liveNow').textContent = s
      ? 'If entered now: sell ' + s.shortK + ' / buy ' + s.longK + ' · SPY ' + num(d.spy) + ' · VIX ' + num(d.vix) + ' · VIX3M ' + num(d.vix3m) + ' · ' + (d.vixNote || '')
      : 'Waiting for a live price.';
    const pos = d.position;
    const lo = $('liveOpen');
    if (pos) {
      const a = pos.advice || {};
      const color = a.level === 'exit' ? 'var(--red)' : a.level === 'watch' || a.level === 'settle' ? 'var(--amber)' : 'var(--green)';
      lo.innerHTML = `<strong style="color:${color}">${esc(a.text || '')}</strong><br>Spread value ${esc(num(pos.spreadValue))} · unrealized ${esc(usd(pos.unrealized))} (model)`;
    } else lo.textContent = 'No open spread. Early exit rule: buy back at the close of any day SPY closes below the short strike before expiry.';
  }
  let liveTimer = null;
  async function tickLive() {
    if (document.hidden) return;
    let wait = 2000;
    try {
      const d = await api('/api/contango-shield/live');
      applyLive(d);
      wait = d.pollMs || 2000;
    } catch (e) {
      if (e.message === 'login') return;
      if ($('liveBadge')) { $('liveBadge').textContent = 'delayed/stale'; $('liveBadge').className = 'src model'; }
      wait = 15000;
    }
    clearTimeout(liveTimer);
    liveTimer = setTimeout(tickLive, wait);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) tickLive(); else clearTimeout(liveTimer); });
  tickLive();
})();
