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
.strat-detail{font-size:12.5px;opacity:.85;overflow-wrap:anywhere}`;
  document.head.appendChild(style);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pct = (x, d = 1) => (Number.isFinite(+x) && x !== null ? (+x).toFixed(d) + '%' : '—');
  const usd = (n) => (Number.isFinite(+n) ? (n < 0 ? '−$' : '$') + Math.abs(+n).toLocaleString('en-US', { maximumFractionDigits: 0 }) : '—');
  const stateCls = (s) => (s === 'ON' || s === 'IN TRADE' ? 'on' : s === 'OFF' || s === 'ERROR' ? 'off' : 'wait');

  function card(s) {
    const p = s.paper || {};
    const bt = s.backtest || {};
    const pnl = p.cumulativePnl != null ? p.cumulativePnl : p.pnl;
    const ago = s.lastRunAt ? Math.round((Date.now() - Date.parse(s.lastRunAt)) / 60000) : null;
    return `<a class="strat-card" href="${esc(s.href)}">
      <h3>${esc(s.name)}</h3><div class="k">${esc(s.kind || '')}${s.status === 'watch-only' ? ' · watch only' : ''} · paper</div>
      <span class="strat-state ${stateCls(s.state)}">${esc(s.state)}</span>
      <div class="strat-detail">${esc(s.stateDetail || '')}</div>
      <div class="strat-row"><span>Paper P&amp;L <b>${esc(usd(pnl || 0))}</b></span><span>Closed <b>${esc(p.closed || 0)}</b></span><span>Win <b>${p.closed ? esc(pct(p.winRate * 100, 0)) : '—'}</b></span></div>
      <div class="strat-row"><span>Backtest: PF <b>${esc(bt.profitFactor != null ? bt.profitFactor.toFixed(2) : '—')}</b></span><span>Win <b>${esc(pct((bt.winRate || 0) * 100, 0))}</b></span><span>Max DD <b>${esc(pct(bt.maxDdPct, 1))}</b></span></div>
      <div class="strat-row k">${ago == null ? 'No check-in yet' : 'Last check-in ' + (ago < 1 ? 'just now' : ago + ' min ago')}${s.lastError ? ' · error: ' + esc(s.lastError) : ''}</div>
    </a>`;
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
