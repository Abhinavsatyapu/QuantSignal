/* QuantSignal Terminal — Flow map (/map) and Strike map (/gex). Data: /api/t/map and /api/t/gex (Nasdaq option book, greeks computed server-side). */
(function () {
  const TM = window.TM, $ = TM.$, esc = TM.esc, px = TM.px, pct = TM.pct, cls = TM.cls, U = TM.ui;
  const big = v => TM.big(v, "$"), dist = (lvl, s) => lvl == null || !s ? "" : ' <span class="' + cls(lvl - s) + '">' + pct((lvl / s - 1) * 100, 1) + "</span>";
  const day = ms => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const biasCol = b => { if (b == null) return "#222"; const t = Math.max(-1, Math.min(1, b / 0.6)); return t >= 0 ? "rgb(" + Math.round(20) + "," + Math.round(50 + 120 * t) + "," + Math.round(40 + 40 * t) + ")" : "rgb(" + Math.round(60 + 160 * -t) + "," + Math.round(30) + "," + Math.round(34) + ")"; };
  const tabs = (id, list, on) => '<div class="tm-tabs" id="' + id + '">' + list.map(t => '<button data-v="' + t + '"' + (t === on ? ' class="on"' : "") + ">" + t + "</button>").join("") + "</div>";
  const wireTabs = (id, fn) => { const el = $("#" + id); el.onclick = e => { const b = e.target.closest("button"); if (!b) return; el.querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b)); fn(b.dataset.v); }; };
  const regimeTag = r => '<span class="badge ' + (/^POS/.test(r || "") ? "green" : "red") + '">' + esc(r || "—") + "</span>";

  // ================= FLOW MAP =================
  const M = { data: null, color: "FLOW BIAS", sort: "prem", dir: -1 };
  function mapPage(root) {
    root.innerHTML = '<div class="tm-wrap" style="padding:0">' + U.panel("fmap", "Options flow map — premium traded today", { foot: " " }) + U.panel("board", "Gamma levels board", { foot: " " }) + "</div>";
    const h = $("#p-fmap > header"); const t = document.createElement("div"); t.innerHTML = tabs("tabs-fcol", ["FLOW BIAS", "GAMMA REGIME", "VS FLIP"], "FLOW BIAS"); h.insertBefore(t.firstChild, h.querySelector(".sp"));
    wireTabs("tabs-fcol", v => { M.color = v; drawMap(); });
    $("#p-fmap").style.setProperty("--hh", Math.max(360, Math.min(560, innerHeight - 330)) + "px");
    window.addEventListener("resize", () => M.data && drawMap());
    TM.poll(async () => { try { const d = await TM.fetchJson("/api/t/map"); M.data = d; TM.report(true, d.at, d.session); U.guard("fmap", drawMap); U.guard("board", drawBoard); TM.fetchJson("/api/t/tape").then(x => TM.setTape(x.quotes)).catch(() => {}); } catch (e) { TM.report(false); U.fail("fmap", e.message); } });
  }
  function colorOf(r) {
    if (M.color === "GAMMA REGIME") { const n = r.netGex / Math.max(1, Math.abs(r.netGex) + Math.abs(r.netVgex || 0) * 0.1); return biasCol(n * 0.6); }
    if (M.color === "VS FLIP") return r.flip ? biasCol(Math.max(-0.6, Math.min(0.6, (r.spot / r.flip - 1) * 20))) : "#2a2a2a";
    return biasCol(r.flowBias);
  }
  function drawMap() {
    const d = M.data, box = $("#b-fmap"); const rows = (d.rows || []).filter(r => r.callPrem + r.putPrem > 0);
    if (!rows.length) { box.innerHTML = '<div class="wait">Scanning option books… ' + d.scanned + "/" + d.universe + " symbols (one every ~6 s in session).</div>"; U.setMeta("fmap", d.at, true); return; }
    let el = box.querySelector(".tm-heat"); if (!el) { box.innerHTML = '<div class="tm-heat"></div>'; el = box.querySelector(".tm-heat"); }
    const W = el.clientWidth, H = el.clientHeight;
    const rects = U.squarify(rows.map(r => ({ v: r.callPrem + r.putPrem, r })).sort((a, b) => b.v - a.v), 0, 0, W, H);
    el.innerHTML = rects.map(x => { const r = x.r, small = x.w < 70 || x.h < 44;
      return '<a class="tile" href="/gex?s=' + encodeURIComponent(r.s) + '" title="' + esc(r.s + " · call $" + TM.big(r.callPrem) + " / put $" + TM.big(r.putPrem) + " · " + r.regime) + '" style="left:' + x.x + "px;top:" + x.y + "px;width:" + x.w + "px;height:" + x.h + "px;background:" + colorOf(r) + '"><b>' + r.s + "</b>" +
        (small ? "" : "<span>" + (r.flowBias == null ? "" : (r.flowBias > 0 ? "C " : "P ") + Math.abs(r.flowBias * 100).toFixed(0) + "%") + "</span><span class=s>" + big(r.callPrem + r.putPrem) + " · " + (r.pct == null ? "" : pct(r.pct)) + "</span>" + (x.h > 70 ? "<span class=s>" + (r.regime || "").replace("·", " ") + "</span>" : "")) + "</a>"; }).join("");
    $("#f-fmap").innerHTML = "Tile size = total option premium traded today (volume × mid × 100, all expiries ≤ 45 d). Colour: <b>FLOW BIAS</b> = (call − put premium) ÷ total (green = call-heavy); <b>GAMMA REGIME</b> = sign of net dealer GEX; <b>VS FLIP</b> = spot above (green) / below (red) the gamma flip. Buy/sell side is not in the free chain. " + d.scanned + "/" + d.universe + " symbols scanned. Click a tile for its strike map. Source: " + esc(d.source) + ".";
    U.setMeta("fmap", d.at, true, '<span class="badge amber">' + rows.length + " names</span>");
  }
  const COLS = [["s", "Sym"], ["spot", "Spot"], ["pct", "Chg"], ["regime", "Regime"], ["flip", "Flip"], ["callWall", "Call wall"], ["putWall", "Put wall"], ["magnet", "Magnet"], ["maxPain", "Max pain"], ["netGex", "Net GEX"], ["netDex", "Net DEX"], ["prem", "Premium"], ["flowBias", "C/P bias"], ["pcrVol", "P/C vol"], ["top", "Top strike (vol)"]];
  function drawBoard() {
    const d = M.data, rows = (d.rows || []).map(r => ({ ...r, prem: r.callPrem + r.putPrem }));
    const k = M.sort; rows.sort((a, b) => { const x = a[k], y = b[k]; return (typeof x === "string" ? String(x).localeCompare(y) : (x ?? -1e99) - (y ?? -1e99)) * M.dir; });
    const th = COLS.map(([k2, n]) => '<th data-k="' + k2 + '"' + (k2 === "s" || k2 === "regime" ? ' class="l"' : "") + ">" + n + (M.sort === k2 ? (M.dir < 0 ? " ▾" : " ▴") : "") + "</th>").join("");
    const tr = rows.map(r => '<tr onclick="location.href=\'/gex?s=' + r.s + '\'"><td class="sym l">' + r.s + (r.dly ? ' <span class="dly">D' + r.dly + "</span>" : "") + "</td><td>" + px(r.spot) + '</td><td class="' + cls(r.pct) + '">' + pct(r.pct) + '</td><td class="l">' + regimeTag(r.regime) + "</td><td>" + (r.flip ? px(r.flip) + dist(r.flip, r.spot) : '<span class="dim">none ±12%</span>') + "</td><td>" + px(r.callWall) + dist(r.callWall, r.spot) + "</td><td>" + px(r.putWall) + dist(r.putWall, r.spot) + "</td><td>" + px(r.magnet) + "</td><td>" + px(r.maxPain) + '</td><td class="' + cls(r.netGex) + '">' + big(r.netGex) + '</td><td class="' + cls(r.netDex) + '">' + big(r.netDex) + "</td><td>" + big(r.prem) + '</td><td class="' + cls(r.flowBias) + '">' + (r.flowBias == null ? "—" : (r.flowBias * 100).toFixed(0) + "%") + "</td><td>" + (r.pcrVol == null ? "—" : r.pcrVol.toFixed(2)) + "</td><td>" + (r.topVol ? px(r.topVol.k) + " · " + TM.big(r.topVol.vol) : "—") + "</td></tr>").join("");
    U.put("board", '<div class="tm-scroll"><table class="tm sortable"><thead><tr>' + th + "</tr></thead><tbody>" + tr + "</tbody></table></div>", d.at, true);
    $("#b-board thead").onclick = e => { const t = e.target.closest("th"); if (!t) return; const k2 = t.dataset.k; if (M.sort === k2) M.dir *= -1; else { M.sort = k2; M.dir = -1; } drawBoard(); };
    $("#f-board").innerHTML = "Net GEX = dealer gamma in $ per 1% move (calls +, puts −). Net DEX = customer delta notional. Flip = spot where total GEX crosses zero (re-priced). Walls = largest call / put GEX strike. Max pain = nearest expiry. Distances vs spot. Open interest is yesterday's OCC count; volume/quotes ~15 min delayed. " + (Object.keys(d.errors || {}).length ? "Errors: " + esc(Object.entries(d.errors).map(([s, m]) => s + " " + m).join("; ")) : "");
  }

  // ================= STRIKE MAP =================
  const G = { sym: (new URLSearchParams(location.search).get("s") || "SPY").toUpperCase(), scope: "all", metric: "GEX", range: 6, d: null };
  const QUICK = ["SPY", "QQQ", "IWM", "NVDA", "TSLA", "AAPL", "META", "AMD", "MSFT", "AMZN"];
  function gexPage(root) {
    document.title = G.sym + " strike map · QuantSignal Terminal";
    root.innerHTML = '<div class="gx-bar"><form id="gx-f"><input id="gx-s" value="' + esc(G.sym) + '" autocapitalize="characters" spellcheck="false" aria-label="Symbol"><button>GO</button></form>' + tabs("gx-q", QUICK, G.sym) + tabs("gx-scope", ["ALL ≤45D", "0DTE", "7D", "30D"], "ALL ≤45D") + tabs("gx-m", ["GEX", "vGEX", "DEX", "OI", "VOL", "PREM"], "GEX") + tabs("gx-r", ["±3%", "±6%", "±12%"], "±6%") + "</div>" +
      '<div class="tm-cols gx"><div class="tm-col">' + U.panel("gstats", G.sym + " key levels") + U.panel("gmove", "Expected move & positioning") + '</div><div class="tm-col">' + U.panel("gbars", "Exposure by strike", { foot: " " }) + '</div><div class="tm-col">' + U.panel("gcurve", "Gamma flip curve", { foot: "Total dealer GEX if spot moved to each price (every contract re-priced at its own IV). Zero crossing = gamma flip." }) + U.panel("ghist", "Session history (this server instance)", { foot: "Sampled about once a minute while the page or the map scanner requests this symbol." }) + U.panel("gheat", "GEX heat map — strike × expiry", { foot: " " }) + "</div></div>";
    $("#gx-f").onsubmit = e => { e.preventDefault(); const v = $("#gx-s").value.trim().toUpperCase(); if (v) location.href = "/gex?s=" + encodeURIComponent(v); };
    wireTabs("gx-q", v => { location.href = "/gex?s=" + v; });
    wireTabs("gx-scope", v => { G.scope = { "ALL ≤45D": "all", "0DTE": "0dte", "7D": "7d", "30D": "30d" }[v]; G.d = null; $("#b-gbars").innerHTML = '<div class="wait">Loading…</div>'; load(); });
    wireTabs("gx-m", v => { G.metric = v; G.d && U.guard("gbars", drawBars); });
    wireTabs("gx-r", v => { G.range = parseFloat(v.replace(/[^0-9.]/g, "")); G.d && U.guard("gbars", drawBars); });
    window.addEventListener("resize", () => { if (G.d) { U.guard("gbars", drawBars); U.guard("gcurve", drawCurve); U.guard("ghist", drawHist); } });
    const load = async () => { try { const d = await TM.fetchJson("/api/t/gex?s=" + encodeURIComponent(G.sym) + "&scope=" + G.scope, 45000); if (d.error) throw new Error(d.error); G.d = d; TM.report(true, d.at, d.session); ["gstats", "gmove", "gbars", "gcurve", "ghist", "gheat"].forEach(id => U.guard(id, R[id])); TM.fetchJson("/api/t/tape").then(x => TM.setTape(x.quotes)).catch(() => {}); }
      catch (e) { TM.report(false); ["gstats", "gbars"].forEach(id => U.fail(id, e.message)); } };
    TM.poll(load);
  }
  const R = {
    gstats() { const d = G.d, L = d.levels, s = d.spot, q = d.quote || {};
      const row = (n, v, x = "") => "<div>" + n + "</div><div>" + v + x + "</div>";
      U.put("gstats", '<div class="gx-spot"><b>' + esc(d.symbol) + "</b> " + px(s) + ' <span class="' + cls(q.pct) + '">' + pct(q.pct) + "</span>" + (q.dly ? ' <span class="dly">DLY ' + q.dly + "m</span>" : "") + " " + regimeTag(d.regime) + '</div><div class="tm-kv">' +
        row("Gamma flip", L.flip ? px(L.flip) : '<span class="dim">no zero-cross within ±12%</span>', dist(L.flip, s)) + row("Call wall (GEX)", px(L.callWall), dist(L.callWall, s)) + row("Put wall (GEX)", px(L.putWall), dist(L.putWall, s)) + row("Gamma magnet (±3%)", px(L.magnet), dist(L.magnet, s)) +
        row("Call OI wall", px(L.callOiWall), dist(L.callOiWall, s)) + row("Put OI wall", px(L.putOiWall), dist(L.putOiWall, s)) + row("Max pain (" + day(L.maxPainExpiry) + ")", px(L.maxPain), dist(L.maxPain, s)) +
        row("Net GEX / 1%", '<span class="' + cls(d.totals.netGex) + '">' + big(d.totals.netGex) + "</span>") + row("Call / Put GEX", big(d.totals.callGex) + " / " + big(d.totals.putGex)) + row("Net vGEX (today's volume)", '<span class="' + cls(d.totals.netVgex) + '">' + big(d.totals.netVgex) + "</span>") + row("Net DEX (customer)", '<span class="' + cls(d.totals.netDex) + '">' + big(d.totals.netDex) + "</span>") +
        "</div>", d.at, true, '<span class="badge amber">' + d.contracts + " contracts · " + d.scopeExpiries + " exp</span>"); },
    gmove() { const d = G.d, L = d.levels, t = d.totals, s = d.spot;
      const row = (n, v) => "<div>" + n + "</div><div>" + v + "</div>";
      U.put("gmove", '<div class="tm-kv">' + row("ATM straddle (" + day(L.maxPainExpiry) + ")", L.straddle ? "$" + L.straddle.toFixed(2) + " (±" + L.expMovePct.toFixed(2) + "%)" : "—") + row("Range by straddle", L.straddle ? px(s - L.straddle) + " – " + px(s + L.straddle) : "—") + row("ATM IV", L.atmIv ? (L.atmIv * 100).toFixed(1) + "%" : "—") + row("1σ by IV to expiry", L.ivMove ? "±" + px(L.ivMove) : "—") +
        row("Call / Put premium today", big(t.callPrem) + " / " + big(t.putPrem)) + row("Flow bias (premium)", t.flowBias == null ? "—" : '<span class="' + cls(t.flowBias) + '">' + (t.flowBias > 0 ? "CALL " : "PUT ") + Math.abs(t.flowBias * 100).toFixed(0) + "%</span>") + row("P/C volume · P/C OI", (t.pcrVol == null ? "—" : t.pcrVol.toFixed(2)) + " · " + (t.pcrOi == null ? "—" : t.pcrOi.toFixed(2))) + row("Call / Put volume", TM.big(t.callVol) + " / " + TM.big(t.putVol)) + row("Call / Put OI", TM.big(t.callOi) + " / " + TM.big(t.putOi)) +
        row("Contracts without IV", d.noIv + " of " + d.contracts + " (no two-sided quote)") + '</div><div class="foot">' + esc(d.source) + ". " + esc(d.method.data) + "</div>", d.at, true); },
    gbars: () => drawBars(), gcurve: () => drawCurve(), ghist: () => drawHist(),
    gheat() { const d = G.d, h = d.heat; if (!h.expiries.length) throw new Error("no expiries");
      const mx = Math.max(1, ...h.cells.flat().filter(v => v != null).map(Math.abs));
      const col = v => v == null ? "transparent" : v >= 0 ? "rgba(46,204,113," + (0.12 + 0.88 * Math.sqrt(v / mx)).toFixed(2) + ")" : "rgba(255,77,77," + (0.12 + 0.88 * Math.sqrt(-v / mx)).toFixed(2) + ")";
      const near = h.strikes.reduce((b, k) => b == null || Math.abs(k - d.spot) < Math.abs(b - d.spot) ? k : b, null);
      U.put("gheat", '<div class="tm-scroll"><table class="tm gx-heat"><thead><tr><th class=l>Strike</th>' + h.expiries.map(e => "<th>" + day(e) + "</th>").join("") + "</tr></thead><tbody>" + h.strikes.map((k, i) => "<tr" + (k === near ? ' class="spotrow"' : "") + "><td class=l>" + px(k) + "</td>" + h.cells[i].map(v => '<td style="background:' + col(v) + '">' + (v == null ? "" : TM.big(v)) + "</td>").join("") + "</tr>").join("") + "</tbody></table></div>", d.at, true);
      $("#f-gheat").innerHTML = "Net GEX ($/1%) per strike per expiry, 25 strikes nearest spot × next 8 expiries; highlighted row = nearest spot."; },
  };
  function canvasIn(id, h) { const b = $("#b-" + id); let c = b.querySelector("canvas"); if (!c) { b.innerHTML = '<canvas class="gx-cv"></canvas>'; c = b.querySelector("canvas"); } const W = b.clientWidth, dpr = devicePixelRatio || 1; c.width = W * dpr; c.height = h * dpr; c.style.height = h + "px"; const x = c.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, W, h); x.font = "10px IBM Plex Mono, monospace"; return { x, W, H: h }; }
  function drawBars() {
    const d = G.d, s = d.spot, L = d.levels, m = G.metric, rng = G.range / 100;
    const ks = d.strikes.filter(k => Math.abs(k.k / s - 1) <= rng); if (!ks.length) throw new Error("no strikes in range");
    const split = m === "OI" || m === "VOL" || m === "PREM";
    const val = k => m === "GEX" ? [k.gex] : m === "vGEX" ? [k.vgex] : m === "DEX" ? [k.dex] : m === "OI" ? [k.cOi, -k.pOi] : m === "VOL" ? [k.cVol, -k.pVol] : [k.cPrem, -k.pPrem];
    const rowH = Math.max(9, Math.min(18, Math.floor(1100 / ks.length))), H = Math.max(320, ks.length * rowH + 30);
    const { x, W } = canvasIn("gbars", H), left = 62, right = W - 10, mid = (left + right) / 2;
    const mx = Math.max(1, ...ks.flatMap(k => val(k).map(Math.abs))), sc = (right - mid - 4) / mx;
    const desc = ks.slice().sort((a, b) => b.k - a.k), yOf = K => 14 + (desc.findIndex(k => k.k <= K) + 0.5) * rowH;
    x.strokeStyle = "#2a2a2a"; x.beginPath(); x.moveTo(mid, 8); x.lineTo(mid, H - 14); x.stroke();
    desc.forEach((k, i) => { const y = 14 + i * rowH, v = val(k);
      x.fillStyle = Math.abs(k.k - s) / s < 0.002 ? "#f5a623" : "#8a8a8a"; x.textAlign = "right"; x.fillText(px(k.k), left - 6, y + rowH * 0.72);
      v.forEach((vv, j) => { if (!vv) return; const w = Math.abs(vv) * sc; x.fillStyle = split ? (j === 0 ? "#2ecc71" : "#ff4d4d") : vv >= 0 ? "#2ecc71" : "#ff4d4d"; x.globalAlpha = 0.85; x.fillRect(vv >= 0 ? mid : mid - w, y + 1, Math.max(1, w), rowH - 2); x.globalAlpha = 1; }); });
    const mark = (K, label, col) => { if (K == null || Math.abs(K / s - 1) > rng) return; const y = K === s ? 14 + (desc.filter(k => k.k > s).length) * rowH : yOf(K); x.strokeStyle = col; x.setLineDash([4, 3]); x.beginPath(); x.moveTo(left, y); x.lineTo(right, y); x.stroke(); x.setLineDash([]); x.fillStyle = col; x.textAlign = "right"; x.fillText(label, right, y - 2); };
    mark(s, "SPOT " + px(s), "#f5a623"); mark(L.flip, "FLIP " + (L.flip ? px(L.flip) : ""), "#b388ff"); mark(L.callWall, "CALL WALL", "#2ecc71"); mark(L.putWall, "PUT WALL", "#ff4d4d"); if (L.maxPain !== L.callWall && L.maxPain !== L.putWall) mark(L.maxPain, "MAX PAIN", "#4fc3f7");
    x.fillStyle = "#666"; x.textAlign = "left"; x.fillText(split ? "◀ puts   calls ▶" : "◀ negative   positive ▶", mid - 60, H - 3); x.textAlign = "right"; x.fillText("max " + (m === "OI" || m === "VOL" ? TM.big(mx) : big(mx)), right, H - 3);
    U.setMeta("gbars", d.at, true, '<span class="badge amber">' + m + " · " + ks.length + " strikes</span>");
    $("#f-gbars").innerHTML = esc({ GEX: d.method.gex, vGEX: d.method.vgex, DEX: d.method.dex, OI: "Open interest by strike (calls right / puts left), previous close OCC count.", VOL: "Today's contract volume by strike (calls right / puts left), ~15 min delayed.", PREM: d.method.flow }[m]) + " " + esc(d.method.iv);
  }
  function lineChart(id, pts, fx, fy, opts = {}) {
    const H = opts.h || 190, { x, W } = canvasIn(id, H), l = 54, r = W - 8, t = 10, b = H - 18; if (pts.length < 2) { x.fillStyle = "#777"; x.fillText(opts.empty || "Not enough samples yet.", l, H / 2); return; }
    const xs = pts.map(fx), ys = pts.map(fy).filter(v => v != null), x0 = Math.min(...xs), x1 = Math.max(...xs); let y0 = Math.min(...ys, opts.zero ? 0 : Infinity), y1 = Math.max(...ys, opts.zero ? 0 : -Infinity); if (y0 === y1) { y0 -= 1; y1 += 1; }
    const X = v => l + (v - x0) / (x1 - x0 || 1) * (r - l), Y = v => b - (v - y0) / (y1 - y0) * (b - t);
    x.strokeStyle = "#222"; [y0, (y0 + y1) / 2, y1].forEach(v => { x.beginPath(); x.moveTo(l, Y(v)); x.lineTo(r, Y(v)); x.stroke(); x.fillStyle = "#777"; x.textAlign = "right"; x.fillText(opts.fy ? opts.fy(v) : TM.big(v), l - 4, Y(v) + 3); });
    if (opts.zero && y0 < 0 && y1 > 0) { x.strokeStyle = "#555"; x.beginPath(); x.moveTo(l, Y(0)); x.lineTo(r, Y(0)); x.stroke(); }
    x.lineWidth = 1.6; x.strokeStyle = opts.col || "#f5a623"; x.beginPath(); pts.forEach((p, i) => { const v = fy(p); if (v == null) return; i ? x.lineTo(X(fx(p)), Y(v)) : x.moveTo(X(fx(p)), Y(v)); }); x.stroke(); x.lineWidth = 1;
    (opts.vlines || []).forEach(([v, lab, c]) => { if (v == null || v < x0 || v > x1) return; x.strokeStyle = c; x.setLineDash([3, 3]); x.beginPath(); x.moveTo(X(v), t); x.lineTo(X(v), b); x.stroke(); x.setLineDash([]); x.fillStyle = c; x.textAlign = "center"; x.fillText(lab, X(v), b + 12); });
    x.fillStyle = "#777"; x.textAlign = "left"; x.fillText(opts.fx ? opts.fx(x0) : x0, l, H - 3); x.textAlign = "right"; x.fillText(opts.fx ? opts.fx(x1) : x1, r, H - 3);
  }
  function drawCurve() { const d = G.d; lineChart("gcurve", d.curve, p => p.s, p => p.gex, { zero: true, col: "#b388ff", fx: v => px(v), vlines: [[d.spot, "SPOT", "#f5a623"], [d.levels.flip, "FLIP", "#b388ff"]] }); U.setMeta("gcurve", d.at, true); }
  function drawHist() { const d = G.d, h = d.history || []; const tf = v => TM.et(new Date(v), false);
    lineChart("ghist", h, p => p.t, p => p.gex, { h: 130, zero: true, col: "#2ecc71", fx: tf, empty: "History starts when this server instance first scans " + d.symbol + " (≈1 sample/min)." });
    U.setMeta("ghist", d.at, true, '<span class="badge">' + h.length + " samples · net GEX</span>"); }

  TM.extraPages = Object.assign(TM.extraPages || {}, { map: mapPage, gex: gexPage });
})();
