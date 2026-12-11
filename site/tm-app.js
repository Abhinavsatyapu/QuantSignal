/* QuantSignal Terminal — native pages (dashboard, ticker, early radar, flow, heat map, risk). All numbers come from /api/t/* (live feeds). */
(function () {
  const TM = window.TM, $ = TM.$, esc = TM.esc, px = TM.px, pct = TM.pct, cls = TM.cls;
  const q = (sel, r = document) => r.querySelector(sel);
  const LABEL = { "^VIX": "VIX", "^TNX": "US 10Y", "DX-Y.NYB": "DXY", "GC=F": "Gold", "CL=F": "WTI", "BTC-USD": "Bitcoin", "^VIX3M": "VIX3M", "^VVIX": "VVIX" };
  const lab = s => LABEL[s] || s;
  const state = { dash: null, sortKey: "pct", sortDir: -1, chartSym: "SPY", chartTf: "1D", chart: null, chartData: null, prev: {} };
  TM.app = { state };
  // ---------- panel scaffolding ----------
  function panel(id, title, opts = {}) {
    return '<section class="pnl" id="p-' + id + '"><header><h3>' + title + '</h3>' + (opts.tabs ? '<div class="tm-tabs" id="tabs-' + id + '">' + opts.tabs.map((t, i) => '<button data-v="' + t + '"' + (t === opts.on ? ' class="on"' : "") + ">" + t + "</button>").join("") + "</div>" : "") + '<span class="sp"></span><span class="meta" id="m-' + id + '"></span></header><div class="body" id="b-' + id + '"' + (opts.mh ? ' style="--mh:' + opts.mh + '"' : "") + '><div class="wait">Loading live data…</div></div>' + (opts.foot ? '<div class="foot" id="f-' + id + '">' + opts.foot + "</div>" : "") + "</section>";
  }
  const meta = {};
  function setMeta(id, at, ok, extra) {
    const m = $("#m-" + id); if (!m) return; const age = at ? (Date.now() - Date.parse(at)) / 1000 : 1e9;
    const st = !ok ? "err" : age > 90 ? "stale" : "ok"; meta[id] = { at, ok };
    m.innerHTML = (extra || "") + (st === "stale" ? '<span class="badge stale">STALE</span>' : st === "err" ? '<span class="badge red">RETRYING</span>' : "") + '<span class="dot ' + st + '"></span><span>' + (at ? TM.et(new Date(at)) : "—") + "</span>";
  }
  function put(id, html, at, ok = true, extra) { const b = $("#b-" + id); if (b && html != null) b.innerHTML = html; setMeta(id, at, ok, extra); }
  function fail(id, msg) { const b = $("#b-" + id); if (b && !b.dataset.hasData) b.innerHTML = '<div class="err">' + esc(msg) + " — retrying every 15 s.</div>"; const m = meta[id]; setMeta(id, m && m.at, false); }
  const guard = (id, fn) => { try { fn(); const b = $("#b-" + id); if (b) b.dataset.hasData = "1"; } catch (e) { console.error(id, e); fail(id, "render error: " + e.message); } };
  // ---------- renderers ----------
  const byS = d => Object.fromEntries((d.quotes || []).filter(x => x && x.last != null).map(x => [x.s, x]));
  function renderIdx(d) {
    const by = byS(d), sp = d.sparks || {};
    $("#b-idx").innerHTML = '<div class="tm-idx">' + d.indices.map(([s, n]) => { const x = by[s]; if (!x) return '<a><div class="n">' + n + '</div><div class="p dim">—</div></a>'; const k = sp[s];
      return '<a href="/t/' + encodeURIComponent(s) + '"><div class="n">' + esc(n) + (x.dly ? ' <span class="dly" title="Exchange data delayed ' + x.dly + ' min">DLY ' + x.dly + "m</span>" : "") + '</div><div class="p">' + px(x.last) + '</div><div class="c ' + cls(x.pct) + '">' + TM.sgn(x.chg) + " &nbsp;" + pct(x.pct) + "</div>" + (k && k.c ? TM.spark(k.c, 100, 20, x.pct >= 0) : "") + "</a>"; }).join("") + "</div>";
  }
  function sortRows(rows) { const k = state.sortKey, dir = state.sortDir; const val = r => k === "s" ? r.s : k === "rvol" ? (r.vol && r.avgVol ? r.vol / r.avgVol : -1) : (r[k] == null ? -1e18 : r[k]); return rows.slice().sort((a, b) => { const x = val(a), y = val(b); return (x > y ? 1 : x < y ? -1 : 0) * dir; }); }
  function renderWatch(d) {
    const by = byS(d), sp = d.sparks || {}, rows = sortRows(d.watch.map(s => by[s]).filter(Boolean));
    const th = (k, t, l) => '<th data-k="' + k + '" class="' + (l ? "l " : "") + (state.sortKey === k ? "srt" + (state.sortDir > 0 ? " asc" : "") : "") + '">' + t + "</th>";
    const html = '<table class="tm"><thead><tr>' + th("s", "Symbol", 1) + th("last", "Last") + th("pct", "Chg %") + '<th class="hide-m" style="cursor:default">1D</th>' + th("rvol", "RVOL") + "</tr></thead><tbody>" + rows.map(r => {
      const rv = r.vol && r.avgVol ? r.vol / r.avgVol : null, pv = state.prev[r.s], fl = pv != null && pv !== r.last ? (r.last > pv ? " flash-up" : " flash-dn") : ""; state.prev[r.s] = r.last;
      return '<tr data-s="' + esc(r.s) + '" class="' + (r.s === state.chartSym ? "cur" : "") + '"><td class="sym">' + esc(r.s) + '</td><td class="' + fl + '">' + px(r.last) + '</td><td class="' + cls(r.pct) + '">' + pct(r.pct) + '</td><td class="hide-m" style="width:64px;padding:2px 6px">' + (sp[r.s] && sp[r.s].c ? TM.spark(sp[r.s].c, 60, 18, r.pct >= 0) : "") + "</td><td>" + (rv == null ? "—" : rv.toFixed(2) + "×") + "</td></tr>"; }).join("") + "</tbody></table>";
    put("watch", html, d.at); const b = $("#b-watch");
    b.querySelectorAll("th[data-k]").forEach(h => h.onclick = () => { const k = h.dataset.k; if (state.sortKey === k) state.sortDir *= -1; else { state.sortKey = k; state.sortDir = k === "s" ? 1 : -1; } renderWatch(state.dash); });
    b.querySelectorAll("tbody tr").forEach(tr => tr.onclick = e => { if (e.metaKey || e.ctrlKey) { location.href = "/t/" + encodeURIComponent(tr.dataset.s); return; } setChartSymbol(tr.dataset.s); renderWatch(state.dash); });
  }
  function riskGrid(p) {
    return '<div class="rg"><div><small>Entry</small>' + px(p.px) + "</div><div><small>Stop</small><span class=dn>" + px(p.stop) + "</span></div><div><small>Stop dist</small><span class=dn>-" + p.riskPct.toFixed(1) + "%</span></div><div><small>ATR(14)</small>" + px(p.atr) + " · " + p.atrPct.toFixed(1) + "%</div><div><small>R : R</small>" + (p.rr == null ? "n/a" : p.rr.toFixed(2)) + "</div><div><small>1Y max DD</small><span class=dn>" + p.maxDD1y.toFixed(0) + "%</span></div></div>" +
      '<div class="foot" style="border:0;background:none;padding:6px 0 0">Stop: ' + esc(p.stopBasis) + (p.target ? " · Target " + px(p.target) + " = " + esc(p.targetBasis) : " · no overhead resistance found") + "</div>";
  }
  function pillFor(id) { return '<span class="tm-pill ' + id.toLowerCase() + '">' + id + "</span>"; }
  function earlyItem(p, full) {
    return '<div class="it"><div class="hd"><a href="/t/' + encodeURIComponent(p.s) + '">' + esc(p.s) + '</a><span class="px">' + px(p.px) + ' <span class="' + cls(p.pct) + '">' + pct(p.pct) + '</span></span><span class="dim" style="font:11px var(--tm-sans)">' + esc(p.name || "") + '</span><span class="sp"></span>' + p.triggers.map(t => pillFor(t.id)).join("") + '<span class="rk ' + p.riskLabel + '" title="Risk score 0–100: stop distance, ATR%, 1Y drawdown, trend, R:R">RISK ' + p.riskScore + " " + p.riskLabel + "</span></div>" +
      '<div class="trig">' + p.triggers.map(t => "<div><b>" + esc(t.name) + ":</b> " + esc(t.detail) + (full ? "<small>Rule: " + esc(t.rule) + "</small>" : '<small title="' + esc(t.rule) + '">Rule: ' + esc(t.rule.length > 96 ? t.rule.slice(0, 94) + "…" : t.rule) + "</small>") + "</div>").join("") + "</div>" + riskGrid(p) + "</div>";
  }
  function renderEarly(d, full) {
    const e = d.early, picks = full ? e.picks : e.picks.slice(0, 6);
    let flt = picks; if (full && state.earlyFilter && state.earlyFilter !== "ALL") flt = picks.filter(p => p.triggers.some(t => t.id === state.earlyFilter));
    const head = e.scanning || e.scanned < e.universe ? '<div class="foot">Scanning universe: ' + e.scanned + "/" + e.universe + " names loaded…</div>" : "";
    put("early", head + (flt.length ? '<div class="tm-early">' + flt.map(p => earlyItem(p, full)).join("") + "</div>" : '<div class="wait">No name currently meets any early-entry rule' + (e.scanned < e.universe ? " (scan in progress)" : "") + ".</div>"), d.at, true, '<span class="badge amber">' + e.picks.length + " signals · " + e.scanned + "/" + e.universe + " scanned</span>");
  }
  function renderFlow(d, full) {
    const f = d.flow, rows = (f.rows || []).slice(0, full ? 80 : 14), tk = (f.tickers || []).slice(0, full ? 16 : 8);
    const bias = '<div style="display:grid;grid-template-columns:repeat(' + (full ? 8 : 4) + ',minmax(0,1fr));gap:1px;background:var(--tm-line);border-bottom:1px solid var(--tm-line)">' + tk.map(t => { const tot = t.callPrem + t.putPrem, cp = tot ? t.callPrem / tot * 100 : 50;
      return '<a href="/t/' + t.s + '" style="background:#0a0a0a;padding:5px 7px;text-decoration:none;color:inherit"><div style="display:flex;justify-content:space-between;font:600 11px var(--tm-mono)"><span class="am">' + t.s + '</span><span class="dim">' + TM.big(tot, "$") + '</span></div><div style="height:5px;background:var(--tm-dn);margin-top:4px"><div style="height:5px;width:' + cp.toFixed(0) + '%;background:var(--tm-up)"></div></div><div style="font:10px var(--tm-mono);color:var(--tm-dim);margin-top:2px">C ' + cp.toFixed(0) + "% · P/C " + (t.pcr == null ? "—" : t.pcr.toFixed(2)) + "</div></a>"; }).join("") + "</div>";
    const tbl = '<table class="tm"><thead><tr><th class="l">Sym</th><th>C/P</th><th>Strike</th><th>Exp</th><th>Last</th><th>Vol</th><th class="hide-m">OI</th><th>Vol/OI</th><th>Premium</th><th>Side</th><th class="hide-m">OTM</th></tr></thead><tbody>' + rows.map(r =>
      '<tr onclick="location.href=\'/t/' + r.s + '\'"><td class="sym">' + r.s + '</td><td class="' + (r.cp === "C" ? "up" : "dn") + '">' + (r.cp === "C" ? "CALL" : "PUT") + "</td><td>" + px(r.strike) + "</td><td>" + (r.exp ? new Date(r.exp).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) + (r.dte != null ? " (" + r.dte + "d)" : "") : "—") + "</td><td>" + px(r.last) + "</td><td>" + TM.big(r.vol) + '</td><td class="hide-m">' + TM.big(r.oi) + "</td><td>" + (r.voi == null ? "new" : r.voi.toFixed(1) + "×") + '</td><td class="am">' + TM.big(r.prem, "$") + '</td><td class="' + (r.aggr === "ASK" || r.aggr === "SWEEP" ? "up" : r.aggr === "BID" ? "dn" : "dim") + '">' + r.aggr + '</td><td class="hide-m">' + (r.otmPct == null ? "—" : r.otmPct.toFixed(1) + "%") + "</td></tr>").join("") + "</tbody></table>";
    const note = '<div class="foot">' + (f.uw ? "Unusual Whales alerts merged. " : "") + "Source: Nasdaq option chains (delayed) — nearest expiry per ticker, contract volume vs open interest, premium = volume × mid × 100. Rule: premium ≥ $150K, volume ≥ 250, vol/OI ≥ 0.5. Side = last trade vs bid/ask (ASK ≈ buyer-initiated). " + (f.uw ? "" : esc(f.uwNote || "") + " ") + (f.errors && f.errors.length ? "Feed issues: " + esc(f.errors.join("; ")) : "") + "</div>";
    put("flow", bias + (rows.length ? tbl : '<div class="wait">No contract has met the unusual-activity rule on this pass.</div>') + note, f.at || d.at, !!f.at, '<span class="badge amber">' + (f.rows || []).length + " prints</span>");
  }
  // squarified treemap
  function squarify(items, x, y, w, h) {
    const out = [], tot = items.reduce((s, i) => s + i.v, 0); if (!tot || w <= 0 || h <= 0) return out; const sc = w * h / tot, it = items.map(i => ({ ...i, a: i.v * sc }));
    function worst(row, side) { const s = row.reduce((t, r) => t + r.a, 0), mx = Math.max(...row.map(r => r.a)), mn = Math.min(...row.map(r => r.a)); return Math.max(side * side * mx / (s * s), s * s / (side * side * mn)); }
    let rest = it.slice(); let cx = x, cy = y, cw = w, ch = h;
    while (rest.length) { const side = Math.min(cw, ch); let row = [rest[0]], i = 1; while (i < rest.length && worst(row.concat(rest[i]), side) <= worst(row, side)) { row.push(rest[i]); i++; }
      const s = row.reduce((t, r) => t + r.a, 0);
      if (cw >= ch) { const rw = s / ch; let yy = cy; row.forEach(r => { const rh = r.a / rw; out.push({ ...r, x: cx, y: yy, w: rw, h: rh }); yy += rh; }); cx += rw; cw -= rw; }
      else { const rh = s / cw; let xx = cx; row.forEach(r => { const rw = r.a / rh; out.push({ ...r, x: xx, y: cy, w: rw, h: rh }); xx += rw; }); cy += rh; ch -= rh; }
      rest = rest.slice(row.length); }
    return out;
  }
  const heatCol = p => { if (p == null) return "#222"; const t = Math.max(-3, Math.min(3, p)) / 3; if (t >= 0) { const a = t; return "rgb(" + Math.round(24 - 6 * a) + "," + Math.round(48 + 118 * a) + "," + Math.round(36 + 40 * a) + ")"; } const a = -t; return "rgb(" + Math.round(56 + 170 * a) + "," + Math.round(28 - 4 * a) + "," + Math.round(32 - 4 * a) + ")"; };
  function renderHeat(d) {
    const box = $("#b-heat"); if (!d.heat || !d.heat.length) throw new Error("no sector data");
    let el = box.querySelector(".tm-heat"); if (!el) { box.innerHTML = '<div class="tm-heat"></div>'; el = box.querySelector(".tm-heat"); }
    const W = el.clientWidth, H = el.clientHeight; const secs = d.heat.map(s => ({ ...s, v: s.names.reduce((t, n) => t + (n.mcap || 0), 0) || 1 })).sort((a, b) => b.v - a.v);
    const rects = squarify(secs.map(s => ({ v: s.v, s })), 0, 0, W, H); let html = "";
    rects.forEach(r => { const s = r.s, lh = 14; const inner = squarify(s.names.map(n => ({ v: n.mcap || 1, n })).sort((a, b) => b.v - a.v), 0, lh, r.w, r.h - lh);
      html += '<div class="sec" style="left:' + r.x + "px;top:" + r.y + "px;width:" + r.w + "px;height:" + r.h + 'px"><div class="lab">' + esc(s.name) + (s.etf ? " &nbsp;" + (s.etf.pct > 0 ? "+" : "") + (s.etf.pct == null ? "" : s.etf.pct.toFixed(2) + "%") : "") + "</div>" +
        inner.map(t => { const n = t.n, fs = Math.max(8, Math.min(18, Math.sqrt(t.w * t.h) / 5)); const small = t.w < 34 || t.h < 24; return '<a class="tile" href="/t/' + encodeURIComponent(n.s) + '" title="' + esc((n.name || n.s) + " " + px(n.last) + " " + pct(n.pct)) + '" style="left:' + t.x + "px;top:" + t.y + "px;width:" + t.w + "px;height:" + t.h + "px;background:" + heatCol(n.pct) + ";--fs:" + fs + 'px">' + (small ? "" : "<b>" + esc(n.s) + "</b><span>" + pct(n.pct) + "</span>") + "</a>"; }).join("") + "</div>"; });
    el.innerHTML = html; put("heat", null, d.at);
  }
  const clamp01 = x => Math.max(0, Math.min(1, x));
  function stress(d) {
    const by = byS(d), c = d.ctx || {}, z = c.zone || {}, bl = c.blocks || {}, parts = [];
    const vix = by["^VIX"] && by["^VIX"].last, v3 = by["^VIX3M"] && by["^VIX3M"].last;
    if (vix != null) parts.push({ k: "VIX level", w: 25, s: clamp01((vix - 12) / (35 - 12)), v: vix.toFixed(2), rule: "12 → 0, 35 → full" });
    if (vix != null && v3) parts.push({ k: "VIX / VIX3M", w: 15, s: clamp01((vix / v3 - 0.85) / (1.1 - 0.85)), v: (vix / v3).toFixed(3), rule: "0.85 → 0, 1.10 (backwardation) → full" });
    if (z.credit && z.credit.hy != null) parts.push({ k: "HY credit spread", w: 20, s: clamp01((z.credit.hy - 3) / (6 - 3)), v: z.credit.hy.toFixed(2) + "%", rule: "3% → 0, 6% → full (FRED OAS)" });
    if (bl.fear && bl.fear.score != null) parts.push({ k: "CNN Fear & Greed", w: 15, s: clamp01((100 - bl.fear.score) / 100), v: bl.fear.score.toFixed(0) + " " + (bl.fear.rating || ""), rule: "greed 100 → 0, fear 0 → full" });
    if (bl.breadth && bl.breadth.upPct != null) parts.push({ k: "Breadth (24 names up)", w: 10, s: clamp01((100 - bl.breadth.upPct) / 100), v: bl.breadth.upPct.toFixed(0) + "% up", rule: "100% up → 0, 0% up → full" });
    const g = z.gamma && z.gamma.spy; if (g && g.norm != null) parts.push({ k: "SPY dealer gamma", w: 15, s: clamp01(-g.norm / 0.5), v: (g.norm > 0 ? "+" : "") + g.norm.toFixed(2) + " norm", rule: "negative net GEX raises stress; −0.5 → full" });
    const W = parts.reduce((t, p) => t + p.w, 0); const score = W ? Math.round(parts.reduce((t, p) => t + p.w * p.s, 0) / W * 100) : null; return { score, parts, W };
  }
  const gaugeCol = s => s < 0.34 ? "var(--tm-up)" : s < 0.6 ? "var(--tm-warn)" : "var(--tm-dn)";
  function renderRisk(d) {
    const st = stress(d), z = (d.ctx || {}).zone || {}, g = z.gamma || {};
    if (st.score == null) throw new Error("no risk inputs");
    const lab = st.score < 34 ? "CALM" : st.score < 60 ? "ELEVATED" : "STRESSED";
    const gam = (t, x) => x ? '<div>' + t + " net GEX</div><div class=" + (x.net >= 0 ? "up" : "dn") + ">" + TM.big(x.net, "$") + " · flip " + (x.flip ? px(x.flip) : "—") + "</div><div>" + t + " walls</div><div>P " + (x.putWall || "—") + " / C " + (x.callWall || "—") + "</div>" : "";
    put("risk", '<div class="tm-score"><div class="big" style="color:' + gaugeCol(st.score / 100) + '">' + st.score + '</div><div class="t"><b style="color:var(--tm-ink)">MARKET STRESS · ' + lab + "</b><br>Weighted blend of " + st.parts.length + " live inputs (weights shown). 0 = calm, 100 = stressed.</div></div>" +
      st.parts.map(p => '<div class="tm-gauge" title="' + esc(p.rule) + '"><div class="lab"><span>' + p.k + " <span class=dim>(w" + p.w + ')</span></span><span style="color:var(--tm-ink)">' + esc(p.v) + '</span></div><div class="tr"><div class="fi" style="width:' + (p.s * 100).toFixed(0) + "%;background:" + gaugeCol(p.s) + '"></div></div></div>').join("") +
      '<div class="tm-kv" style="margin-top:6px">' + (z.credit ? "<div>Credit regime</div><div>" + esc(z.credit.state || "—") + " · " + esc(z.credit.trend || "") + "</div>" : "") + (z.dial ? "<div>Regime dial</div><div>" + esc(z.dial.label) + " (" + z.dial.score + "/" + z.dial.max + ")</div>" : "") + gam("SPY", g.spy) + gam("QQQ", g.qqq) + "</div>", d.at, true);
  }
  function renderHealth(d) {
    const c = d.ctx || {}, S = c.strategies || [], feeds = d.feeds || [];
    const strat = S.map(s => '<tr><td class="l">' + esc(s.name) + '</td><td class="' + (s.state === "ON" ? "up" : "dim") + '">' + esc(s.state) + '</td><td>' + (s.lastRunAt ? TM.age(s.lastRunAt) + " ago" : "—") + "</td><td>" + (s.paper ? (s.paper.closed || 0) : "—") + "</td><td>" + (s.backtest ? (s.backtest.winRate * 100).toFixed(0) + "% / " + s.backtest.profitFactor + " / " + s.backtest.maxDdPct + "%" : "—") + '</td><td class="' + (s.lastError ? "dn" : "up") + '">' + (s.lastError ? "ERR" : "OK") + "</td></tr>").join("");
    const fd = feeds.map(f => '<tr><td class="l">' + esc(f.name) + '</td><td class="' + (f.ok ? "up" : "dn") + '">' + (f.ok ? "UP" : "DOWN") + "</td><td>" + (f.ms == null ? "—" : f.ms + " ms") + "</td><td>" + TM.age(f.at) + "</td><td class=l style='max-width:130px;overflow:hidden;text-overflow:ellipsis'>" + esc(f.detail || f.error || "") + "</td></tr>").join("");
    const fresh = [["Quotes", d.at], ["Options flow", d.flow && d.flow.at], ["Macro blocks", c.blocks && c.blocks.updatedAt], ["Gamma zone", c.zone && c.zone.updatedAt]].map(a => "<div>" + a[0] + "</div><div>" + (a[1] ? TM.age(a[1]) + " old" : "<span class=dn>no data</span>") + "</div>").join("");
    put("health", '<div class="tm-kv">' + fresh + '</div><table class="tm"><thead><tr><th class="l">Strategy (paper)</th><th>State</th><th>Run</th><th>Paper n</th><th>BT win/PF/DD</th><th>Health</th></tr></thead><tbody>' + (strat || '<tr><td colspan=6 class=l>No strategy summary</td></tr>') + '</tbody></table><table class="tm"><thead><tr><th class="l">Data feed</th><th>Status</th><th>Latency</th><th>Age</th><th class="l">Detail</th></tr></thead><tbody>' + fd + "</tbody></table>" + '<div class="foot">Backtest columns are historical results stored in the repo (data/*/summary.json), shown for comparison with the live paper record — not forecasts.</div>', d.at, true);
  }
  function renderMacro(d) {
    const bl = (d.ctx || {}).blocks || {}, by = byS(d), z = (d.ctx || {}).zone || {}, cu = bl.curve, fg = bl.fear;
    const rows = [];
    if (cu && !cu.error) { rows.push(["3M / 2Y / 10Y / 30Y", [cu.m3, cu.y2, cu.y10, cu.y30].map(v => v == null ? "—" : v.toFixed(2)).join(" / ")]); if (cu.y10 != null && cu.y2 != null) rows.push(["2s10s spread", ((cu.y10 - cu.y2) * 100).toFixed(0) + " bp" + (cu.y10 < cu.y2 ? " (inverted)" : "")]); rows.push(["Curve as of", esc(cu.asOf || "")]); }
    if (fg && fg.score != null) rows.push(["Fear & Greed", fg.score.toFixed(0) + " " + esc(fg.rating || "") + " · prev " + (fg.prevClose == null ? "—" : fg.prevClose.toFixed(0)) + " · 1w " + (fg.week == null ? "—" : fg.week.toFixed(0)) + " · 1m " + (fg.month == null ? "—" : fg.month.toFixed(0))]);
    if (z.credit) rows.push(["HY spread (OAS)", z.credit.hy.toFixed(2) + "% · 20d " + TM.sgn(z.credit.d20, 0) + "bp · 60d " + TM.sgn(z.credit.d60, 0) + "bp"], ["IG spread", z.credit.ig == null ? "—" : z.credit.ig.toFixed(2) + "%"]);
    if (bl.credit) rows.push(["HYG / IEF ratio", bl.credit.ratio.toFixed(3) + " · 20d " + TM.pct(bl.credit.d20)]);
    (bl.blocks || []).filter(b => b.value != null).slice(0, 6).forEach(b => rows.push([esc(b.name), TM.n(b.value) + " " + esc(b.unit || "")]));
    const ev = (z.econ || []).map(e => "<div>" + esc(e.name) + "</div><div class=" + (e.upcoming ? "am" : "dim") + ">" + esc(e.date) + (e.time ? " " + esc(e.time) : "") + (e.inDays != null ? " · " + (e.inDays === 0 ? "today" : e.inDays + "d") : "") + "</div>").join("");
    put("macro", '<div class="tm-kv">' + rows.map(r => "<div>" + r[0] + "</div><div>" + r[1] + "</div>").join("") + (ev ? '<div style="grid-column:1/-1;color:var(--tm-amber);font:700 10px var(--tm-mono);letter-spacing:.12em;background:#0e0e0e">CALENDAR</div>' + ev : "") + "</div>", (bl.updatedAt) || d.at, true);
  }
  function renderNews(d) {
    const n = d.news; if (!n) throw new Error("no news"); put("news", '<div class="tm-news">' + (n.items || []).slice(0, 14).map(i => '<a href="' + esc(i.link || "#") + '" target="_blank" rel="noopener">' + esc(i.title) + "<small>" + esc(i.src) + " · " + TM.age(new Date(i.t).toISOString()) + " ago</small></a>").join("") + "</div>" + (n.failed && n.failed.length ? '<div class="foot">Feeds down: ' + esc(n.failed.join(", ")) + "</div>" : ""), n.at || d.at, true);
  }
  // ---------- chart panel ----------
  async function loadChart() {
    try { const d = await TM.fetchJson("/api/t/chart?symbol=" + encodeURIComponent(state.chartSym) + "&tf=" + state.chartTf); state.chartData = d; TM.report(true, d.at, d.session); drawChartPanel(d); }
    catch (e) { const m = meta.chart; setMeta("chart", m && m.at, false); if (!state.chartData) { const b = $("#b-chart"); if (b) b.innerHTML = '<div class="err">Chart feed: ' + esc(e.message) + " — retrying.</div>"; } }
  }
  function drawChartPanel(d) {
    const qd = d.quote || {}, a = d.analysis || {}, b = $("#b-chart"); if (!b) return;
    if (!b.querySelector(".tm-chartbox")) { b.innerHTML = '<div class="tm-qh" id="qh"></div><div class="tm-chartbox" id="cb"></div><div class="tm-legend" id="lg"></div>'; state.chart = TMChart.mount($("#cb")); }
    $("#qh").innerHTML = '<span class="s">' + esc(d.symbol) + '</span><span class="nm">' + esc(qd.name || "") + '</span><span class="px">' + px(qd.last) + '</span><span class="ch ' + cls(qd.chg) + '">' + TM.sgn(qd.chg) + " (" + pct(qd.pct) + ")</span>" + '<span class="kv">O <b>' + px(qd.open) + "</b> H <b>" + px(qd.high) + "</b> L <b>" + px(qd.low) + "</b> Vol <b>" + TM.big(qd.vol) + "</b> 52w <b>" + px(qd.lo52) + "–" + px(qd.hi52) + "</b></span>" + (qd.ext ? '<span class="kv">' + qd.ext.tag + " <b>" + px(qd.ext.px) + "</b> " + pct(qd.ext.pct) + "</span>" : "") + '<a class="tm-btn" style="margin-left:auto;text-decoration:none" href="/t/' + encodeURIComponent(d.symbol) + '">OPEN ▸</a>';
    state.chart.set(d, true);
    const sys = a.system || {};
    $("#lg").innerHTML = '<span><i style="background:#45b8ff;opacity:.5"></i>Accumulation zone</span><span><i style="background:#1fc97f"></i>Buy level</span><span><i style="background:#ff4d52"></i>Resistance</span><span><i style="background:#ffcf4d"></i>EMA20</span><span><i style="background:#45b8ff"></i>EMA50</span><span><i style="background:#b48cff"></i>EMA200</span><span>▲ BRK/PB · ▼ EXIT</span>' + (sys.direction ? "<span>System: <b style='color:var(--tm-amber2)'>" + esc(sys.direction) + "</b>" + (sys.score != null ? " " + sys.score + "/" + sys.max : "") + "</span>" : "") + '<span class="dim">' + esc(d.source || "") + "</span>";
    setMeta("chart", d.at, true);
  }
  function setChartSymbol(s) { state.chartSym = s; state.chartData = null; const b = $("#b-chart"); if (b) b.innerHTML = '<div class="wait">Loading ' + esc(s) + "…</div>"; loadChart(); }
  // ---------- pages ----------
  function applyDash(d, kind) {
    state.dash = d; TM.report(true, d.at, d.session); TM.setTape(d.quotes);
    const R = (id, fn) => guard(id, fn);
    if (kind === "dash") { R("idx", () => renderIdx(d)); R("watch", () => renderWatch(d)); R("early", () => renderEarly(d, false)); R("flow", () => renderFlow(d, false)); R("heat", () => renderHeat(d)); R("risk", () => renderRisk(d)); R("health", () => renderHealth(d)); R("macro", () => renderMacro(d)); R("news", () => renderNews(d)); }
    if (kind === "early") R("early", () => renderEarly(d, true));
    if (kind === "flow") R("flow", () => renderFlow(d, true));
    if (kind === "heat") R("heat", () => renderHeat(d));
    if (kind === "risk") { R("risk", () => renderRisk(d)); R("health", () => renderHealth(d)); R("macro", () => renderMacro(d)); }
  }
  function startDash(kind, ids) {
    TM.poll(async () => { try { const d = await TM.fetchJson("/api/t/dash", 40000); applyDash(d, kind); if (d.warnings && d.warnings.length) console.warn("dash warnings", d.warnings); } catch (e) { TM.report(false); ids.forEach(id => fail(id, "Data feed: " + e.message)); } });
  }
  const pages = {
    dash(root) {
      root.innerHTML = '<div id="p-idx" style="margin-bottom:6px"><div id="b-idx"><div class="wait">Loading indices…</div></div></div><div class="tm-cols">' +
        '<div class="tm-col a">' + panel("watch", "Watchlist", { mh: "560px", foot: "Click a row to chart it · ⌘/Ctrl-click or the OPEN button opens the full ticker page. RVOL = today's volume ÷ 3-month average." }) + panel("news", "Headlines", { mh: "420px" }) + "</div>" +
        '<div class="tm-col b">' + panel("chart", "Chart", { tabs: ["5m", "15m", "1H", "1D", "1W"], on: "1D" }) + panel("early", "Early entry radar — what can we pick up earlier", { mh: "720px", foot: 'Rules shown per signal. Screening aid only — every figure is computed from live quotes, daily bars and option chains. <a href="/early" style="color:var(--tm-amber2)">Full radar ▸</a>' }) + panel("flow", "Unusual options flow", { mh: "520px" }) + panel("heat", "Sector heat map", { foot: "Tile size = market cap, colour = day change (±3% scale). Source: Yahoo Finance quotes." }) + "</div>" +
        '<div class="tm-col c">' + panel("risk", "Risk monitor") + panel("health", "Model & data health", { mh: "620px" }) + panel("macro", "Macro & credit", { mh: "520px" }) + "</div></div>";
      $("#tabs-chart").onclick = e => { const bt = e.target.closest("button"); if (!bt) return; $("#tabs-chart").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === bt)); state.chartTf = bt.dataset.v; state.chartData = null; if ($("#b-chart")) $("#b-chart").innerHTML = '<div class="wait">Loading…</div>'; loadChart(); };
      root.insertAdjacentHTML("beforeend", '<nav class="tm-mobtabs">' + [["watch", "Markets"], ["chart", "Chart"], ["early", "Early"], ["flow", "Flow"], ["heat", "Heat"], ["risk", "Risk"]].map(t => '<a href="#p-' + t[0] + '">' + t[1] + "</a>").join("") + "</nav>");
      startDash("dash", ["idx", "watch", "early", "flow", "heat", "risk", "health", "macro", "news"]); TM.poll(loadChart);
    },
    early(root) {
      root.innerHTML = '<div class="tm-wrap" style="max-width:1100px;padding:0">' + panel("early", "Early entry radar — what can we pick up earlier", { foot: "" }) + "</div>";
      const h = $("#p-early > header"); const sel = document.createElement("div"); sel.className = "tm-tabs"; sel.innerHTML = ["ALL", "ACC", "BUY", "BRK", "MOM", "FLOW"].map(k => '<button data-v="' + k + '"' + (k === "ALL" ? ' class="on"' : "") + ">" + k + "</button>").join(""); h.insertBefore(sel, h.querySelector(".sp"));
      state.earlyFilter = "ALL"; sel.onclick = e => { const b = e.target.closest("button"); if (!b) return; sel.querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b)); state.earlyFilter = b.dataset.v; if (state.dash) renderEarly(state.dash, true); };
      $("#f-early") || $("#p-early").insertAdjacentHTML("beforeend", '<div class="foot" id="f-early"></div>');
      $("#f-early").innerHTML = "<b>Method.</b> Universe: 76 liquid US stocks. ACC = accumulation base (range ≤ 3.2×ATR over 14–30 bars, ≥54% up-close volume). BUY = price within 0.75 ATR of a computed support / 50-EMA / 61.8% retrace. BRK = above the 20-day high on ≥1.3× pace volume. MOM = 20>50 EMA, RSI 50–70 rising. FLOW = bullish option premium skew ≥ 0.40 on ≥ $1M. Risk score (0–100) = 35·stop distance/8% + 25·ATR%/5% + 20·|1Y max drawdown|/50% + 10 if below the 200-EMA + 10 if R:R < 1.5 (or no overhead target). Stop = nearest support/buy level − 1 ATR (else price − 2 ATR). Not investment advice.";
      startDash("early", ["early"]);
    },
    flow(root) { root.innerHTML = '<div class="tm-wrap" style="max-width:1500px;padding:0">' + panel("flow", "Unusual options flow") + "</div>"; startDash("flow", ["flow"]); },
    heat(root) { root.innerHTML = '<div class="tm-wrap" style="padding:0">' + panel("heat", "Sector heat map", { foot: "Tile size = market cap, colour = day change (±3% scale). Source: Yahoo Finance quotes." }) + "</div>"; $("#p-heat").style.setProperty("--hh", Math.max(420, innerHeight - 190) + "px"); startDash("heat", ["heat"]); window.addEventListener("resize", () => state.dash && guard("heat", () => renderHeat(state.dash))); },
    risk(root) { root.innerHTML = '<div class="tm-cols rk3"><div class="tm-col">' + panel("risk", "Risk monitor") + panel("macro", "Macro & credit") + '</div><div class="tm-col wide">' + panel("health", "Model & data health") + "</div></div>"; startDash("risk", ["risk", "health", "macro"]); },
    ticker(root) {
      const sym = decodeURIComponent(location.pathname.split("/").pop()).toUpperCase(); state.chartSym = sym; document.title = sym + " · QuantSignal Terminal";
      root.innerHTML = '<div class="tm-cols tk"><div class="tm-col b">' + panel("chart", sym, { tabs: ["5m", "15m", "1H", "1D", "1W"], on: "1D" }) + panel("plan", "Trade plan & risk", {}) + '</div><div class="tm-col c">' + panel("levels", "Levels & zones", {}) + panel("stats", "Quote & statistics", {}) + "</div></div>";
      $("#b-chart").style.setProperty("--ch", "520px"); $("#tabs-chart").onclick = e => { const bt = e.target.closest("button"); if (!bt) return; $("#tabs-chart").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === bt)); state.chartTf = bt.dataset.v; state.chartData = null; loadTicker(); };
      const loadTicker = async () => { try { const d = await TM.fetchJson("/api/t/chart?symbol=" + encodeURIComponent(sym) + "&tf=" + state.chartTf); state.chartData = d; TM.report(true, d.at, d.session); const cbox = $("#b-chart"); drawChartPanel(d); $(".tm-chartbox").style.setProperty("--ch", "520px"); tickerPanels(d); TM.setTape((await TM.fetchJson("/api/t/tape").catch(() => ({ quotes: [] }))).quotes); }
        catch (e) { TM.report(false); const b = $("#b-chart"); if (!state.chartData) b.innerHTML = '<div class="err">' + esc(e.message) + " — no data for " + esc(sym) + ". Check the ticker.</div>"; setMeta("chart", meta.chart && meta.chart.at, false); } };
      TM.poll(loadTicker);
    },
  };
  function tickerPanels(d) {
    const a = d.analysis || {}, qd = d.quote || {}, A = a.atr, last = qd.last || d.bars[d.bars.length - 1].c, sys = a.system || {};
    const buys = (a.buyLevels || []).map(b => "<tr><td class=l>BUY " + b.n + "</td><td>" + px(b.price) + "</td><td class=" + cls(b.distPct) + ">" + pct(b.distPct) + "</td><td class=dn>" + px(b.stop) + "</td><td class=l>" + esc(b.label) + "</td></tr>").join("");
    const res = (a.resistance || []).map(r => "<tr><td class=l>RES</td><td>" + px(r.price) + "</td><td class=" + cls(r.price - last) + ">" + pct((r.price / last - 1) * 100) + "</td><td>—</td><td class=l>" + r.touches + " pivot touches</td></tr>").join("");
    const zones = (a.zones || []).map(z => "<tr><td class=l>ZONE</td><td>" + px(z.lo) + "–" + px(z.hi) + "</td><td>" + z.bars + " bars</td><td>" + (z.upVol * 100).toFixed(0) + "%↑</td><td class=l>" + (z.to >= d.bars.length - 6 ? "active" : "past") + "</td></tr>").join("");
    put("levels", '<table class="tm"><thead><tr><th class=l>Type</th><th>Price</th><th>Dist</th><th>Stop</th><th class=l>Basis</th></tr></thead><tbody>' + (buys + res + zones || '<tr><td colspan=5 class=l>No levels on this timeframe (levels are computed on daily bars).</td></tr>') + '</tbody></table><div class="foot">' + esc((a.rules || {}).zones || "") + "<br>" + esc((a.rules || {}).buy || "") + "<br>" + esc((a.rules || {}).signals || "") + "</div>", d.at, true);
    const lb = (a.buyLevels || [])[0], stop = lb ? lb.price - A : last - 2 * A, risk = last - stop, nextRes = (a.resistance || [])[0];
    const rr = nextRes ? (nextRes.price - last) / risk : null;
    put("plan", '<div class="tm-kv"><div>System signal (8-factor)</div><div class=am>' + esc(sys.direction || "n/a") + (sys.score != null ? " · " + sys.score + "/" + sys.max : "") + "</div><div>ATR(14)</div><div>" + (A ? px(A) + " (" + (A / last * 100).toFixed(2) + "%)" : "—") + "</div><div>RSI(14)</div><div>" + (a.rsi == null ? "—" : a.rsi.toFixed(0)) + "</div><div>Stop (" + (lb ? "BUY1 − 1 ATR" : "price − 2 ATR") + ")</div><div class=dn>" + px(stop) + " (−" + (risk / last * 100).toFixed(1) + "%)</div><div>Next resistance</div><div>" + (nextRes ? px(nextRes.price) + " (" + pct((nextRes.price / last - 1) * 100) + ")" : "none found") + "</div><div>Reward : risk to resistance</div><div>" + (rr == null ? "n/a" : rr.toFixed(2)) + "</div>" + (sys.direction === "LONG" ? "<div>System entry / stop / TP1</div><div>" + px(sys.entry) + " / " + px(sys.stop) + " / " + px(sys.tp1) + "</div>" : "<div>System plan</div><div class=dim>" + esc(sys.reason || "WAIT") + "</div>") + '</div><div class="foot">' + esc((a.rules || {}).system || "") + " Levels use completed daily bars plus the live quote.</div>", d.at, true);
    put("stats", '<div class="tm-kv"><div>Last</div><div>' + px(qd.last) + "</div><div>Day change</div><div class=" + cls(qd.pct) + ">" + TM.sgn(qd.chg) + " / " + pct(qd.pct) + "</div><div>Open / High / Low</div><div>" + px(qd.open) + " / " + px(qd.high) + " / " + px(qd.low) + "</div><div>Prev close</div><div>" + px(qd.prev) + "</div><div>Volume (avg 3M)</div><div>" + TM.big(qd.vol) + " (" + TM.big(qd.avgVol) + ")</div><div>52-week range</div><div>" + px(qd.lo52) + " – " + px(qd.hi52) + "</div><div>Market cap</div><div>" + TM.big(qd.mcap, "$") + "</div><div>Session</div><div>" + esc(qd.state || "—") + "</div><div>Quote source</div><div>" + esc(qd.src || "") + "</div></div>", d.at, true);
  }
  TM.ui = { panel, put, fail, setMeta, guard, squarify };
  TM.mountPage = function () { const root = $("#root"); if (!root) return; const k = document.body.dataset.page; const all = Object.assign({}, pages, TM.extraPages || {}); if (all[k]) all[k](root); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", TM.mountPage); else setTimeout(TM.mountPage, 0);
})();
