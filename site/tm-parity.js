/* QuantSignal Terminal — rebuilt Macro Fundamentals, Macro Quants, Macro Blocks, Cohort Review and Connors strategy pages.
   Data: /api/p/macro, /api/p/blocks, /api/p/connors (computed server-side from Yahoo / Treasury.gov / FRED). 15 s poll via TM.poll. */
(function () {
  const TM = window.TM, $ = TM.$, esc = TM.esc, px = TM.px, pct = TM.pct, cls = TM.cls, U = TM.ui;
  const n2 = v => v == null || !isFinite(v) ? "—" : (+v).toFixed(2), n1 = v => v == null || !isFinite(v) ? "—" : (+v).toFixed(1), n0 = v => v == null || !isFinite(v) ? "—" : Math.round(v);
  const sg = (v, d = 1) => v == null || !isFinite(v) ? "—" : '<span class="' + cls(v) + '">' + (v > 0 ? "+" : "") + (+v).toFixed(d) + "</span>";
  const STC = { Ignition: "amber", Expansion: "green", Mature: "amber", Deterioration: "red", Decline: "red" };
  const stage = s => '<span class="badge ' + (STC[s] || "") + '">' + esc(s || "—") + "</span>";
  const sortState = {};
  // sortable table: cols = [key, label, fmt(row) -> html, align?]
  function table(id, cols, rows, opt = {}) {
    const st = sortState[id] || (sortState[id] = { k: opt.sort || null, d: opt.dir || -1 });
    const r = st.k ? [...rows].sort((a, b) => { const x = a[st.k], y = b[st.k]; return (x == null) - (y == null) || (typeof x === "string" ? x.localeCompare(y) : x - y) * st.d; }) : rows;
    return '<div class="tm-scroll"><table class="tm" data-tid="' + id + '"><thead><tr>' + cols.map(c => '<th data-k="' + c[0] + '" class="' + (c[3] || "") + (st.k === c[0] ? " srt" + (st.d > 0 ? " asc" : "") : "") + '">' + c[1] + "</th>").join("") + "</tr></thead><tbody>" +
      (r.length ? r.map(x => '<tr' + (opt.link ? ' data-href="' + esc(opt.link(x)) + '"' : "") + (opt.rowCls ? ' class="' + opt.rowCls(x) + '"' : "") + ">" + cols.map(c => '<td class="' + (c[3] || "") + '">' + c[2](x) + "</td>").join("") + "</tr>").join("") : '<tr><td colspan="' + cols.length + '" class="l" style="color:var(--tm-dim)">' + (opt.empty || "No rows match right now.") + "</td></tr>") + "</tbody></table></div>";
  }
  document.addEventListener("click", e => { const th = e.target.closest("table.tm[data-tid] th"); if (th) { const id = th.closest("table").dataset.tid, s = sortState[id]; s.d = s.k === th.dataset.k ? -s.d : -1; s.k = th.dataset.k; (redraw[id] || (() => {}))(); return; }
    const tr = e.target.closest("tr[data-href]"); if (tr) location.href = tr.dataset.href; });
  const redraw = {};
  const linkT = x => "/t/" + encodeURIComponent(x.s || x.sym || x.etf);
  function svgLines(series, w = 600, h = 200, opt = {}) {   // series: [{name, pts:[[label, y]], color}]
    const all = series.flatMap(s => s.pts.map(p => p[1])).filter(isFinite); if (!all.length) return '<div class="wait">No data</div>';
    let lo = Math.min(...all, opt.zero ? 0 : Infinity), hi = Math.max(...all, opt.zero ? 0 : -Infinity); if (hi === lo) hi = lo + 1;
    const X = (i, n) => 36 + (w - 44) * (n <= 1 ? 0 : i / (n - 1)), Y = v => 8 + (h - 24) * (1 - (v - lo) / (hi - lo));
    const grid = [lo, (lo + hi) / 2, hi].map(v => '<line x1="36" x2="' + (w - 8) + '" y1="' + Y(v) + '" y2="' + Y(v) + '" stroke="#222"/><text x="2" y="' + (Y(v) + 3) + '" fill="#777" font-size="9">' + v.toFixed(Math.abs(hi - lo) < 5 ? 2 : 0) + "</text>").join("");
    const zero = lo < 0 && hi > 0 ? '<line x1="36" x2="' + (w - 8) + '" y1="' + Y(0) + '" y2="' + Y(0) + '" stroke="#555" stroke-dasharray="3 3"/>' : "";
    return '<svg viewBox="0 0 ' + w + " " + h + '" style="width:100%;height:auto;font-family:var(--tm-mono)">' + grid + zero + series.map(s => '<polyline fill="none" stroke-width="1.5" stroke="' + s.color + '" points="' + s.pts.map((p, i) => X(i, s.pts.length).toFixed(1) + "," + Y(p[1]).toFixed(1)).join(" ") + '"/>').join("") + "</svg>" +
      (series.length > 1 ? '<div class="pl-leg">' + series.map(s => '<span><i style="background:' + s.color + '"></i>' + esc(s.name) + "</span>").join("") + "</div>" : "");
  }
  const PAL = ["#ffa028", "#1fc97f", "#4aa3ff", "#ff4d52", "#c77dff", "#ffd166", "#06d6a0", "#ef476f"];
  const stars = n => '<span class="pl-star">' + "★".repeat(n) + '<i>' + "★".repeat(5 - n) + "</i></span>";
  // House rubric of which playbook fits each regime (5 = best). It's our opinion table, shown as such on the page.
  const MATRIX = [["NARROW ROTATION", "Money rotating into a few leaders", [5, 2, 3, 5, 4]], ["BROAD PARTICIPATION", "Most names trending together", [4, 3, 5, 5, 3]], ["QUIET CORRELATED", "Low dispersion, everything together", [3, 4, 2, 2, 4]], ["MACRO SHOCK", "Fear event, correlations → 1", [1, 1, 1, 1, 2]]];
  const sessionGate = d => TM.report(true, d.at, d.session);
  function poll(url, fn, ids) { TM.poll(async () => { try { const d = await TM.fetchJson(url, 40000); if (d.error) throw new Error(d.error); TM.report(true, d.at); fn(d); TM.fetchJson("/api/t/tape").then(x => TM.setTape(x.quotes)).catch(() => {}); } catch (e) { TM.report(false); ids.forEach(id => U.fail(id, e.message)); } }); }
  const wrap = html => '<div class="tm-wrap" style="padding:0">' + html + "</div>";
  const classic = href => '<a class="pl-classic" href="' + href + '">classic view ↗</a>';

  // ================= MACRO FUNDAMENTALS =================
  function macroPage(root) {
    root.innerHTML = wrap('<div class="pl-banner" id="regime"><div class="wait">Loading regime…</div></div>' +
      U.panel("m2", "Liquidity backdrop — US M2", { foot: " " }) +
      '<div class="tm-cols rk3">' + '<div class="tm-col">' + U.panel("rin", "⇢ Rotating IN", { foot: " " }) + '</div><div class="tm-col">' + U.panel("rout", "⇠ Rotating OUT", { foot: " " }) + '</div><div class="tm-col">' + U.panel("emg", "Emerging leaders", { foot: " " }) + "</div></div>" +
      U.panel("mtx", "Strategy suitability by regime", { foot: " " }) + U.panel("bo", "Regime breakout watchlist", { foot: " " }) + U.panel("sh", "Sector health", { foot: " " }));
    poll("/api/p/macro", d => {
      U.guard("regime", () => { const col = { "BROAD PARTICIPATION": "up", "NARROW ROTATION": "amber", "QUIET CORRELATED": "dim", "MACRO SHOCK": "dn" }[d.regime];
        $("#regime").innerHTML = '<div class="pl-reg ' + col + '"><small>MARKET REGIME — DISPERSION × BREADTH × VIX</small><b>' + esc(d.regime) + "</b><span>" + esc(d.why) + '</span></div><div class="pl-chips"><span>Breadth >SMA50 <b>' + n0(d.breadth) + "%</b> (5d ago " + n0(d.breadth5) + '%)</span><span>Dispersion 21d <b>' + n1(d.dispersion) + "%</b> · " + n0(d.dispPct) + 'th pct</span><span>VIX <b>' + n1(d.vix) + "</b></span><span>Universe <b>" + d.universe + "</b> names</span>" + classic("/macro.html") + "</div>"; });
      U.guard("m2", () => { const m = d.m2; U.put("m2", m.ok ? '<div class="pl-chips"><span>M2 <b>$' + TM.big(m.level * 1e9) + "</b> (" + esc(m.asOf) + ')</span><span class="' + cls(m.yoy) + '">YoY <b>' + pct(m.yoy) + '</b></span><span class="' + cls(m.mom) + '">MoM <b>' + pct(m.mom) + "</b></span><span>" + (m.atHigh ? "at a 3-year high" : "below 3-year high") + "</span><span>" + (m.yoy > 0 ? "expanding" : "contracting") + "</span></div>" : '<div class="err">' + esc(m.error) + "</div>", d.at, true);
        $("#f-m2").textContent = "Source: FRED M2SL (monthly, seasonally adjusted, $bn)."; });
      const rcols = [["name", "Industry", x => '<span title="' + esc(x.s) + '">' + esc(x.name) + "</span>", "l"], ["dRS", "dRS", x => sg(x.dRS)], ["rsNow", "RS now", x => sg(x.rsNow)], ["r21", "1M", x => sg(x.r21)], ["r63", "3M", x => sg(x.r63)]];
      [["rin", "rotIn"], ["rout", "rotOut"], ["emg", "emerging"]].forEach(([id, k]) => { redraw[id] = () => U.put(id, table(id, rcols, d[k], { link: linkT, empty: "No industry crossed into leadership in the last 20 sessions." }), d.at, true); U.guard(id, redraw[id]); });
      $("#f-rin").textContent = $("#f-rout").textContent = $("#f-emg").textContent = d.method.rotation + " Universe: 32 industry ETFs.";
      U.guard("mtx", () => { U.put("mtx", '<div class="tm-scroll"><table class="tm"><thead><tr><th class="l">Regime</th><th>Breakouts</th><th>Mean reversion</th><th>Pair trades</th><th>Sector rotation</th><th>Trend following</th></tr></thead><tbody>' +
        MATRIX.map(([r, sub, s]) => '<tr class="' + (r === d.regime ? "cur" : "") + '"><td class="l"><b>' + r + (r === d.regime ? ' <span class="badge amber">NOW</span>' : "") + '</b><br><small style="color:var(--tm-dim)">' + sub + "</small></td>" + s.map(n => "<td>" + stars(n) + "</td>").join("") + "</tr>").join("") + "</tbody></table></div>", d.at, true);
        $("#f-mtx").textContent = "Which playbook fits each regime (house rubric, 5★ = best fit). Current regime highlighted. " + d.method.regime; });
      redraw.bo = () => U.put("bo", table("bo", [["s", "Symbol", x => esc(x.s), "l sym"], ["sector", "Sector", x => esc(x.sector) + (x.leading ? ' <span class="badge green">LEAD</span>' : ""), "l"], ["last", "Price", x => px(x.last)], ["state", "Breakout", x => '<span class="badge ' + (x.state === "BREAKOUT" ? "green" : "amber") + '">' + x.state + "</span>"], ["toHigh", "vs 60d high", x => sg(x.toHigh, 2) + "%"], ["r21", "Ret 21d", x => sg(x.r21) + "%"], ["rsNow", "RS21", x => sg(x.rsNow)], ["vs50", "vs SMA50", x => sg(x.vs50) + "%"]], d.breakouts, { link: linkT, empty: "No universe name within 3% of its 60-session high and above SMA50." }), d.at, true);
      U.guard("bo", redraw.bo); $("#f-bo").textContent = "Names within 3% of their 60-session closing high and above SMA50; sectors with rising RS (dRS > 0) flagged LEAD and listed first. Context, not automated signals.";
      redraw.sh = () => U.put("sh", table("sh", [["name", "Sector", x => esc(x.name) + ' <small style="color:var(--tm-dim)">' + x.etf + "</small>", "l"], ["stage", "Stage", x => stage(x.stage), "l"], ["day", "Day", x => sg(x.day, 2) + "%"], ["rsNow", "RS21", x => sg(x.rsNow)], ["dRS", "dRS", x => sg(x.dRS)], ["breadth", "Breadth", x => n0(x.breadth) + "%"], ["score", "Score", x => n2(x.score)]], d.sectors, { sort: "score", link: x => "/t/" + x.etf }), d.at, true);
      U.guard("sh", redraw.sh); const st = d.sectors.filter(s => s.stage === "Expansion" || s.stage === "Ignition").length, wk = d.sectors.filter(s => s.stage === "Decline" || s.stage === "Deterioration").length;
      $("#f-sh").textContent = "Strong " + st + " · Neutral " + (d.sectors.length - st - wk) + " · Weak " + wk + ". " + d.method.stage + " Source: " + d.source + ".";
    }, ["m2", "rin", "rout", "emg", "mtx", "bo", "sh"]);
  }

  // ================= MACRO QUANTS =================
  function quantsPage(root) {
    root.innerHTML = wrap(U.panel("qc", "Sector cohort model — 13 sectors", { foot: " " }) + U.panel("qm", "Sector members", { foot: " " }));
    let pick = null;
    poll("/api/p/macro", d => {
      U.guard("qc", () => { U.put("qc", '<div class="pl-cards">' + [...d.sectors].sort((a, b) => (b.score ?? -9) - (a.score ?? -9)).map(s => '<button class="pl-card' + (pick === s.name ? " on" : "") + '" data-n="' + esc(s.name) + '"><div class="t"><b>' + esc(s.name) + "</b><small>n=" + s.n + "</small></div>" + stage(s.stage) +
        '<div class="r"><span>EPS gr ' + (s.eps == null ? "—" : n0(s.eps) + "%") + "</span><span>brdth " + n0(s.breadth) + "%</span><span>score " + n2(s.score) + '</span></div><div class="r"><span>' + s.etf + " " + sg(s.day, 2) + "%</span><span>RS21 " + sg(s.rsNow) + "</span><span>RS63 " + sg(s.rs63) + "</span></div></button>").join("") + "</div>" + classic("/macro-quants.html"), d.at, true);
        $("#b-qc").querySelectorAll(".pl-card").forEach(b => b.onclick = () => { pick = b.dataset.n; U.guard("qc", () => {}); drawM(); $("#b-qc").querySelectorAll(".pl-card").forEach(x => x.classList.toggle("on", x === b)); });
        $("#f-qc").textContent = "Stage: " + d.method.stage + " Score: " + d.method.score + " Breadth = % of members above their 50-day average. Click a card for its members."; });
      const drawM = () => { const s = d.sectors.find(x => x.name === pick) || d.sectors[0]; redraw.qm = () => U.put("qm", "<div class=pl-sub>" + esc(s.name) + " · " + s.etf + "</div>" + table("qm", [["s", "Symbol", x => esc(x.s), "l sym"], ["last", "Last", x => px(x.last)], ["pct", "Day", x => sg(x.pct, 2) + "%"], ["r21", "21d", x => sg(x.r21) + "%"], ["above50", "> SMA50", x => x.above50 == null ? "—" : x.above50 ? '<span class="up">yes</span>' : '<span class="dn">no</span>']], s.members, { link: linkT }), d.at, true); redraw.qm(); $("#f-qm").textContent = "Source: " + d.source + "."; };
      U.guard("qm", drawM);
    }, ["qc", "qm"]);
  }

  // ================= MACRO BLOCKS =================
  function blocksPage(root) {
    root.innerHTML = wrap('<div class="pl-chips big" id="chips"><div class="wait">Loading state…</div></div>' + '<div class="tm-cols tk"><div class="tm-col">' + U.panel("chg", "What changed (vs 5 sessions ago)", { foot: " " }) + '</div><div class="tm-col b">' + U.panel("flags", "Risk flags", { foot: " " }) + "</div></div>" + '<div class="pl-blocks" id="blk"></div>');
    poll("/api/p/blocks", d => {
      const tone = l => /firming|easing|tightening|lower|expanding|weakening|falling|stable|steady|little|average|flat/.test(l) ? "green" : /n\/a/.test(l) ? "" : /mixed|sticky/.test(l) ? "amber" : "red";
      $("#chips").innerHTML = d.chips.map(c => '<span class="badge ' + tone(c.label) + '" title="' + esc(c.detail) + '">' + esc(c.k) + ": " + esc(c.label) + "</span>").join("") + classic("/macro-blocks.html");
      U.guard("chg", () => { U.put("chg", d.changed.length ? '<ul class="pl-list">' + d.changed.map(c => "<li><b>" + esc(c.block) + "</b> " + esc(c.from) + " → <b>" + esc(c.to) + "</b></li>").join("") + "</ul>" : '<div class="wait">No block changed state in the last 5 sessions.</div>', d.at, true); $("#f-chg").textContent = "Same rules applied to the close 5 sessions ago."; });
      U.guard("flags", () => { U.put("flags", d.flags.length ? '<ul class="pl-list">' + d.flags.map(f => '<li class="dn">⚠ ' + esc(f) + "</li>").join("") + "</ul>" : '<div class="wait">No risk flag tripped.</div>', d.at, true); $("#f-flags").textContent = "Flags: VIX/VIX3M > 1 · HYG/IEF −1.5% in 5d · 10Y ±20 bp in 5d · DXY +3% in 20d · WTI ±8% in 5d · 10Y < 2Y."; });
      $("#blk").innerHTML = d.cards.map(c => { const age = c.fresh ? (Date.now() - Date.parse(c.fresh)) / 864e5 : null;
        return '<section class="pnl"><header><h3>' + c.id + " · " + esc(c.title) + '</h3><span class="sp"></span><span class="badge ' + (c.st ? tone(c.st.label) : "") + '">' + esc(c.st ? c.st.label : "n/a") + '</span></header><div class="body"><div class="pl-q">' + esc(c.q) + "</div>" +
          (c.err ? '<div class="err">' + esc(c.err) + "</div>" : '<table class="tm"><tbody>' + c.rows.map(([k, v]) => '<tr><td class="l">' + esc(k) + "</td><td>" + (typeof v === "number" ? n2(v) : esc(v ?? "—")) + "</td></tr>").join("") + "</tbody></table>") +
          (c.spark ? svgLines([{ name: c.title, color: "#ffa028", pts: c.spark.map((v, i) => [i, v]) }], 320, 90) : "") + '</div><div class="foot">' + esc(c.st ? c.st.detail || "" : "") + (c.fresh ? ' · data ' + new Date(c.fresh).toISOString().slice(0, 10) + (age > 4 ? ' <span class="badge stale">STALE</span>' : ' <span class="badge live">FRESH</span>') : "") + "</div></section>"; }).join("");
    }, ["chg", "flags"]);
  }

  // ================= COHORT REVIEW =================
  function cohortPage(root) {
    root.innerHTML = wrap('<div class="tm-cols tk"><div class="tm-col">' + U.panel("cb", "Cohort board — sector lifecycle", { foot: " " }) + '</div><div class="tm-col b">' + U.panel("ca", "Allocation — $100k framework", { foot: " " }) + "</div></div>" + U.panel("cl", "Wave ledger — stage transitions (last ~6 months)", { foot: " " }));
    poll("/api/p/macro", d => {
      const order = ["Ignition", "Expansion", "Mature", "Deterioration", "Decline"];
      redraw.cb = () => U.put("cb", '<div class="pl-lanes">' + order.map(s => '<div><h4>' + stage(s) + "</h4>" + d.board.filter(b => b.stage === s).map(b => '<a href="/t/' + b.etf + '"><b>' + esc(b.sector) + "</b><small>" + b.etf + " · " + (b.days ?? "—") + "d in stage · RS21 " + sg(b.rsNow) + "</small></a>").join("") + "</div>").join("") + "</div>" + classic("/cohorts.html"), d.at, true);
      U.guard("cb", redraw.cb); $("#f-cb").textContent = d.method.stage;
      redraw.ca = () => U.put("ca", table("ca", [["sector", "Sector", x => esc(x.sector), "l"], ["stage", "Stage", x => stage(x.stage), "l"], ["pct", "Weight", x => n1(x.pct) + "%"], ["usd", "$", x => "$" + x.usd.toLocaleString()]], d.alloc, { link: x => "/t/" + x.etf, empty: "No sector in Ignition/Expansion/Mature — 100% cash." }) + '<div class="pl-sub">Cash ' + n1(d.cash) + "% · $" + Math.round(d.cash * 1000).toLocaleString() + "</div>", d.at, true);
      U.guard("ca", redraw.ca); $("#f-ca").textContent = d.method.allocation + " Illustrative only — not an order.";
      redraw.cl = () => U.put("cl", table("cl", [["date", "Date", x => esc(x.date), "l"], ["sector", "Sector", x => esc(x.sector), "l"], ["etf", "Proxy", x => esc(x.etf), "l"], ["from", "From", x => stage(x.from), "l"], ["to", "To", x => stage(x.to), "l"], ["px", "Close", x => px(x.px)]], d.ledger, { link: x => "/t/" + x.etf }), d.at, true);
      U.guard("cl", redraw.cl); $("#f-cl").textContent = "Every stage change of each sector proxy ETF, computed day by day from daily closes. Source: " + d.source + ".";
    }, ["cb", "ca", "cl"]);
  }

  // ================= CONNORS STRATEGIES =================
  function connorsPage(root) {
    const F = { side: "Both", uni: "Both", st: "All" };
    root.innerHTML = wrap('<div class="pl-filters" id="flt"></div>' + U.panel("now", "Current opportunities", { tabs: ["FIRING NOW", "ONE CONDITION AWAY"], on: "FIRING NOW", foot: " " }) +
      '<div class="tm-cols tk"><div class="tm-col">' + U.panel("cum", "Cumulative return by strategy (sum of trade %)", { foot: " " }) + '</div><div class="tm-col b">' + U.panel("avg", "Avg return per trade — ETFs vs single names", { foot: " " }) + "</div></div>" +
      '<div class="tm-cols tk"><div class="tm-col">' + U.panel("lb", "Strategy leaderboard", { foot: " " }) + '</div><div class="tm-col b">' + U.panel("dist", "Distribution of per-trade returns", { foot: " " }) + "</div></div>");
    let tab = "FIRING NOW", D = null;
    $("#tabs-now").onclick = e => { const b = e.target.closest("button"); if (!b) return; tab = b.dataset.v; $("#tabs-now").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b)); draw(); };
    const sel = (k, opts) => '<label>' + k + ' <select data-k="' + k + '">' + opts.map(o => "<option" + (F[k] === o ? " selected" : "") + ">" + o + "</option>").join("") + "</select></label>";
    function draw() { if (!D) return; const d = D;
      if (!$("#flt").dataset.ok) { $("#flt").innerHTML = sel("side", ["Both", "long", "short"]) + sel("uni", ["Both", "ETF", "Single"]) + sel("st", ["All", ...d.board.map(b => b.id)]) + '<span class="pl-sub">' + d.symbols + " symbols · backtest " + esc(d.from || "") + " → today · " + d.tradesBy.length + " trades</span>" + classic("/cohort-strategies.html"); $("#flt").dataset.ok = 1;
        $("#flt").onchange = e => { F[e.target.dataset.k] = e.target.value; draw(); }; }
      const okS = b => (F.side === "Both" || b.side === F.side) && (F.st === "All" || b.id === F.st), okU = u => F.uni === "Both" || u === F.uni;
      const boards = d.board.filter(okS), ids = new Set(boards.map(b => b.id));
      redraw.now = () => U.put("now", table("now", [["sym", "Symbol", x => esc(x.sym), "l sym"], ["uni", "Type", x => x.uni, "l"], ["name", "Strategy", x => esc(x.name), "l"], ["side", "Side", x => '<span class="' + (x.side === "long" ? "up" : "dn") + '">' + x.side + "</span>", "l"], ["missing", tab === "FIRING NOW" ? "Exit rule" : "Missing condition", x => esc(tab === "FIRING NOW" ? x.exit : x.missing), "l"], ["last", "Last", x => px(x.last)], ["rsi2", "RSI(2)", x => n1(x.rsi2)], ["vs200", "vs SMA200", x => sg(x.vs200) + "%"], ["pb", "%b", x => n2(x.pb)]],
        d.now.filter(x => ids.has(x.st) && okU(x.uni) && (tab === "FIRING NOW" ? x.state === "FIRING" : x.state === "ONE AWAY")), { link: linkT, empty: tab === "FIRING NOW" ? "Nothing firing on the latest close." : "Nothing one condition away." }), d.at, true);
      U.guard("now", redraw.now); $("#f-now").textContent = "Signals are evaluated on the latest daily close (intraday the last bar is the live price). Conditions per strategy are in the leaderboard.";
      U.guard("cum", () => { U.put("cum", svgLines(boards.map((b, i) => ({ name: b.name, color: PAL[d.board.indexOf(b) % PAL.length], pts: b.curve.length ? b.curve : [["", 0]] })), 600, 220, { zero: true }), d.at, true); $("#f-cum").textContent = "Running sum of closed-trade returns (%) by exit date, all symbols in the universe filter ignored here. Close-to-close, no costs."; });
      U.guard("avg", () => { const rows = boards.map(b => ({ id: b.id, name: b.name, e: b.etf.avg, s: b.single.avg, en: b.etf.n, sn: b.single.n }));
        const mx = Math.max(0.01, ...rows.flatMap(r => [Math.abs(r.e || 0), Math.abs(r.s || 0)]));
        U.put("avg", '<div class="pl-bars">' + rows.map(r => '<div><span>' + esc(r.name) + "</span>" + [["ETF", r.e, r.en, "#4aa3ff"], ["Single", r.s, r.sn, "#ffa028"]].map(([k, v, n, c]) => '<div class="b"><i style="width:' + (Math.abs(v || 0) / mx * 100) + "%;background:" + (v < 0 ? "#ff4d52" : c) + '"></i><em>' + k + " " + (v == null ? "—" : (v > 0 ? "+" : "") + v.toFixed(2) + "%") + " (" + n + ")</em></div>").join("") + "</div>").join("") + "</div>", d.at, true); $("#f-avg").textContent = "Average close-to-close return per trade (count in brackets)."; });
      redraw.lb = () => U.put("lb", table("lb", [["name", "Strategy", x => esc(x.name) + '<br><small style="color:var(--tm-dim)">' + esc(x.rules) + " · exit " + esc(x.exit) + "</small>", "l"], ["side", "Side", x => x.side, "l"], ["n", "Trades", x => x.n], ["win", "Win %", x => n1(x.win)], ["avg", "Avg %", x => sg(x.avg, 2)], ["pf", "PF", x => n2(x.pf)], ["avgDays", "Days", x => n1(x.avgDays)], ["total", "Sum %", x => sg(x.total)]], boards, { sort: "total" }), d.at, true);
      U.guard("lb", redraw.lb); $("#f-lb").textContent = "Source: " + d.source + ". Entry at the signal close, exit at the close the exit rule fires or after 10 sessions.";
      U.guard("dist", () => { const r = d.tradesBy.filter(t => ids.has(t[0]) && okU(t[1])).map(t => t[2]); const bins = []; for (let b = -10; b < 10; b++) bins.push(r.filter(x => x >= b && x < b + 1 || (b === -10 && x < -9) || (b === 9 && x >= 9)).length); const mx = Math.max(1, ...bins);
        U.put("dist", '<div class="pl-hist">' + bins.map((n, i) => '<i title="' + (i - 10) + "% to " + (i - 9) + "%: " + n + '" style="height:' + (n / mx * 100) + "%;background:" + (i < 10 ? "#ff4d52" : "#1fc97f") + '"></i>').join("") + '</div><div class="pl-sub">−10% … +10% in 1% bins · ' + r.length + " trades · median " + (r.length ? n2([...r].sort((a, b) => a - b)[r.length >> 1]) : "—") + "%</div>", d.at, true); $("#f-dist").textContent = "Per-trade returns for the filtered strategies and universe."; });
    }
    poll("/api/p/connors", d => { D = d; draw(); }, ["now", "cum", "avg", "lb", "dist"]);
  }
  TM.extraPages = Object.assign(TM.extraPages || {}, { "p-macro": macroPage, "p-macro-quants": quantsPage, "p-macro-blocks": blocksPage, "p-cohorts": cohortPage, "p-cohort-strategies": connorsPage });
})();
