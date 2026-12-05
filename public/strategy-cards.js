(function () {
  'use strict';
  const host = document.getElementById('strategyCardList');
  if (!host) return;
  const style = document.createElement('style');
  style.textContent = `.strat-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:12px}
.strat-card{display:block;text-decoration:none;color:inherit;border:1px solid var(--line,#26314a);border-radius:10px;padding:14px;background:var(--panel2,#111a2b)}
.strat-card:hover{border-color:var(--blue,#5b9dff)}
.strat-card h3{margin:0 0 2px;font-size:16px}.strat-card .k{font-size:12px;opacity:.7}
.strat-state{display:inline-block;font-family:var(--mono,monospace);font-size:11px;letter-spacing:.05em;padding:2px 8px;border-radius:99px;margin:8px 0 6px;border:1px solid currentColor}
.strat-state.on{color:#3ddc97}.strat-state.off{color:#ff6b6b}.strat-state.wait{color:#f5c15a}
.strat-row{display:flex;gap:14px;flex-wrap:wrap;font-size:12.5px;margin-top:8px}.strat-row b{font-family:var(--mono,monospace)}
.strat-detail{font-size:12.5px;opacity:.85;overflow-wrap:anywhere}
.strat-card table{width:100%;border-collapse:collapse;font-size:12px;margin-top:8px}
.strat-card th,.strat-card td{padding:4px 6px;border-bottom:1px solid var(--line,#26314a);text-align:left;white-space:nowrap}
.strat-card th{font-size:10.5px;opacity:.7;font-weight:600;text-transform:uppercase;letter-spacing:.04em}
.strat-card .tw{overflow-x:auto}
.ok{color:#3ddc97;font-weight:700}.no{color:#ff6b6b;font-weight:700}
.strat-card h4{margin:12px 0 0;font-size:12px;opacity:.85;text-transform:uppercase;letter-spacing:.05em}`;
  document.head.appendChild(style);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pct = (x, d = 1) => (Number.isFinite(+x) && x !== null ? (+x).toFixed(d) + '%' : '—');
  const usd = (n) => (Number.isFinite(+n) ? (n < 0 ? '−$' : '$') + Math.abs(+n).toLocaleString('en-US', { maximumFractionDigits: 0 }) : '—');
  const stateCls = (s) => (s === 'ON' || s === 'IN TRADE' ? 'on' : s === 'OFF' || s === 'ERROR' ? 'off' : 'wait');

  const mark = (b) => (b ? '<span class="ok" aria-label="pass">✓</span>' : '<span class="no" aria-label="fail">✗</span>');
  const num = (n, d = 2) => (Number.isFinite(+n) && n !== null ? (+n).toFixed(d) : '—');

  function rulesBlock(s) {
    if (!s.rules || !s.rules.length) return '';
    return '<h4>Rules</h4><div class="tw"><table><tbody>' +
      s.rules.map((r) => `<tr><td>${mark(r.pass)}</td><td>${esc(r.label)}</td><td>${esc(r.detail || '')}</td></tr>`).join('') + '</tbody></table></div>';
  }

  function legsTable(legs, extraHead) {
    return '<div class="tw"><table><thead><tr><th>Action</th><th>Type</th><th>Strike</th><th>Expiry</th>' + (extraHead ? '<th>Qty</th>' : '') + '<th>Contract</th></tr></thead><tbody>' +
      legs.map((l) => `<tr><td class="${/SELL|SOLD/.test(l.action) ? 'no' : 'ok'}">${esc(l.action)}</td><td>${esc(l.type)}</td><td>${esc(l.strike)}</td><td>${esc(l.expiry || '')}</td>${extraHead ? `<td>${esc(l.qty)}</td>` : ''}<td style="font-family:var(--mono,monospace)">${esc(l.symbol)}</td></tr>`).join('') + '</tbody></table></div>';
  }

  function contangoBody(s) {
    let html = rulesBlock(s);
    if (s.openPosition) {
      const p = s.openPosition;
      html += `<h4>Open paper position · week ${esc(p.week)}</h4>` + legsTable(p.legs.map((l) => ({ ...l, expiry: p.expiry })), false) +
        `<div class="strat-row">Lots <b>${esc(p.lots)}</b> · credit <b>${esc(num(p.credit))}</b> · expires <b>${esc(p.expiry)}</b></div>`;
      const adv = p.advice || {};
      if (adv.text) html += `<div class="strat-row"><span class="strat-state ${adv.level === 'exit' ? 'off' : adv.level === 'ok' ? 'on' : 'wait'}">EARLY EXIT · ${esc((adv.level || '').toUpperCase())}</span></div><div class="strat-detail">${esc(adv.text)}</div>`;
    }
    const o = s.order;
    if (o) {
      const all = (s.rules || []).every((r) => r.pass);
      html += `<h4>${all ? 'Options to trade this Friday' : 'Options if the rules turn ✓ by Friday'}</h4>` + legsTable(o.legs, true) +
        `<div class="strat-row"><span>Credit ≈ <b>$${esc(num(o.creditModel))}</b> (model)</span><span>Max loss <b>${esc(usd(o.maxLoss))}</b></span><span>Max profit <b>${esc(usd(o.maxProfit))}</b></span><span>Breakeven <b>${esc(num(o.breakeven))}</b></span></div>` +
        `<div class="strat-row"><b>Exit plan:</b>&nbsp;${esc(o.exitPlan || '')}</div>` +
        `<div class="strat-row k">${esc(o.placeAt)}. Sized for ${esc(usd(o.account))} at ${esc(pct(o.riskPct * 100, 1))} risk. Strikes move with SPY and VIX until Friday.</div>`;
    }
    return html;
  }

  function pullbackBody(s) {
    const L = s.ruleLabels || {};
    const ids = Object.keys(L);
    let html = '';
    if (ids.length) html += '<h4>Rules</h4><div class="strat-detail">' + ids.map((k, i) => `${i + 1}. ${esc(L[k])}`).join('<br>') + '</div>';
    if (s.openPositions && s.openPositions.length) {
      html += '<h4>Paper positions</h4><div class="tw"><table><thead><tr><th>Stock</th><th>Action</th><th>Shares</th><th>Entry</th><th>Stop</th></tr></thead><tbody>' +
        s.openPositions.map((p) => `<tr><td><b>${esc(p.tkr)}</b></td><td>${esc(p.action)}</td><td>${esc(p.qty == null ? '≈ $15k' : p.qty)}</td><td>${esc(num(p.entry))}</td><td>${esc(num(p.stop))}</td></tr>`).join('') + '</tbody></table></div>';
    }
    if (s.names && s.names.length) {
      html += `<h4>Stocks · week ending ${esc(s.week)}</h4><div class="tw"><table><thead><tr><th>Stock</th>${ids.map((k, i) => `<th title="${esc(L[k])}">${i + 1}</th>`).join('')}<th>Signal</th></tr></thead><tbody>` +
        s.names.map((n) => `<tr><td><b>${esc(n.tkr)}</b></td>${ids.map((k) => { const t = (n.tests || []).find((x) => x.id === k); return `<td>${mark(t && t.pass)}</td>`; }).join('')}<td class="${n.buy ? 'ok' : ''}">${n.buy ? 'BUY Monday' : n.passed + '/5'}</td></tr>`).join('') + '</tbody></table></div>';
    } else {
      html += '<div class="strat-row k">The stock list appears after the next Friday-close scan.</div>';
    }
    return html;
  }

  function card(s) {
    const p = s.paper || {};
    const bt = s.backtest || {};
    const pnl = p.cumulativePnl != null ? p.cumulativePnl : p.pnl;
    const ago = s.lastRunAt ? Math.round((Date.now() - Date.parse(s.lastRunAt)) / 60000) : null;
    return `<div class="strat-card">
      <h3><a href="${esc(s.href)}" style="color:inherit;text-decoration:none">${esc(s.name)}</a></h3><div class="k">${esc(s.kind || '')}${s.status === 'watch-only' ? ' · watch only' : ''} · paper</div>
      <span class="strat-state ${stateCls(s.state)}">${esc(s.state)}</span>
      ${s.rules && s.rules.length ? '' : `<div class="strat-detail">${esc(s.stateDetail || '')}</div>`}
      ${s.id === 'contango-shield' ? contangoBody(s) : s.id === 'pullback-squeeze' ? pullbackBody(s) : ''}
      <div class="strat-row"><span>Paper P&amp;L <b>${esc(usd(pnl || 0))}</b></span><span>Closed <b>${esc(p.closed || 0)}</b></span><span>Win <b>${p.closed ? esc(pct(p.winRate * 100, 0)) : '—'}</b></span></div>
      <div class="strat-row"><span>Backtest: PF <b>${esc(bt.profitFactor != null ? bt.profitFactor.toFixed(2) : '—')}</b></span><span>Win <b>${esc(pct((bt.winRate || 0) * 100, 0))}</b></span><span>Max DD <b>${esc(pct(bt.maxDdPct, 1))}</b></span></div>
      <div class="strat-row k">${ago == null ? 'No check-in yet' : 'Automated · last check-in ' + (ago < 1 ? 'just now' : ago + ' min ago')}${s.lastError ? ' · error: ' + esc(s.lastError) : ''}</div>
      <div class="strat-row"><a href="${esc(s.href)}">Open ${esc(s.name)} →</a></div>
    </div>`;
  }

  async function load() {
    try {
      const r = await fetch('/api/strategies/summary', { credentials: 'same-origin' });
      if (r.status === 401) return;
      const d = await r.json();
      host.innerHTML = (d.strategies || []).map(card).join('') || '<p class="market-note">No strategies.</p>';
    } catch (e) {
      host.innerHTML = `<p class="market-note">Strategies unavailable: ${esc(e.message)}</p>`;
    }
  }
  load();
  setInterval(() => { if (!document.hidden) load(); }, 60000);
})();
