/* QuantSignal Terminal — 2000-series grid bot console. UI only: talks to the user's unchanged grid-bot server
   (express + ccxt) through the portal proxy at /grids/api/*. Market panels read Binance public market data
   (data-api.binance.vision) directly from the browser — no keys, no orders. */
(function () {
  const TM = window.TM, $ = TM.$, esc = TM.esc, U = TM.ui;
  const API = "/grids/api", MD = "https://data-api.binance.vision/api/v3";
  const S = { sym: localStorage.getItem("gb.sym") || "SOLUSDT", src: localStorage.getItem("gb.src") || "binance_spot", bot: null, online: null, hedge: false, kl: null, depth: null, tick: null, period: "24h" };
  const f = (v, d = 4) => v == null || !isFinite(v) ? "—" : Number(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  const usd = v => v == null || !isFinite(v) ? "—" : (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const tsf = t => t ? new Date(t).toLocaleTimeString("en-GB", { hour12: false }) : "—";
  function page(root) {
    root.innerHTML = '<div class="gb-head"><div><span class="gb-k">2000 SERIES</span> <b>GRID BOT</b> <span class="dim">finite loss · stop-loss bounded grid</span></div><div id="gb-status" class="gb-st"><span class="dot"></span> checking bot backend…</div></div>' +
      U.panel("gshock", "MD1 overview — market shock", { foot: " " }) + U.panel("gten", "Tenants", { foot: " " }) +
      '<div class="tm-cols gb"><div class="tm-col">' + U.panel("gcfg", "Configuration") + U.panel("gacct", "Account") + '</div><div class="tm-col">' + U.panel("gmkt", "Market", {}) + U.panel("gladder", "Grid ladder & open orders") + U.panel("grts", "Round trips & report") + '</div><div class="tm-col">' + U.panel("gstats", "Live P&L") + U.panel("gbook", "Order book (top 12)") + U.panel("ghedge", "Coin-M hedge") + U.panel("glog", "Bot log") + "</div></div>";
    cfgForm(); TM.poll(loadBot); TM.poll(loadMarket); TM.poll(loadShock);
  }
  function cfgForm() {
    const v = JSON.parse(localStorage.getItem("gb.cfg") || "{}"), inp = (id, label, step, ph) => '<label>' + label + '<input id="' + id + '" type="number" step="' + step + '" placeholder="' + ph + '" value="' + (v[id] ?? "") + '"></label>';
    U.put("gcfg", '<form id="gb-form" class="gb-form"><label>Venue<select id="priceSource"><option value="binance_spot">Binance Spot</option><option value="binance_futures">Binance Futures (USDT-M)</option><option value="binance_coinm">Binance Coin-M</option></select></label>' +
      '<label>Symbol<input id="symbol" value="' + esc(S.sym) + '" autocapitalize="characters" spellcheck="false"></label>' + inp("distance", "Distance ± from live price ($)", "0.01", "e.g. 10") + '<div class="gb-2">' + inp("avgSellSpacing", "Sell spacing ($)", "0.01", "1") + inp("avgBuySpacing", "Buy spacing ($)", "0.01", "1") + "</div>" + '<div class="gb-2">' + inp("targetSpread", "Target spread ($)", "0.01", "0.5") + inp("qtyPerStep", "Qty per step", "0.001", "0.1") + "</div>" +
      '<label class="gb-tog"><input type="checkbox" id="hedgeEnabled"> Coin-M hedge</label><div class="gb-2" id="gb-hedge">' + inp("hedgePct", "Hedge % of inventory", "5", "80") + inp("hedgeThreshold", "Rebalance threshold", "0.5", "1") + "</div>" +
      '<div class="gb-lim"><div>Upper limit<b id="gb-up">—</b></div><div>Lower limit<b id="gb-lo">—</b></div></div><div class="gb-btns"><button type="button" id="gb-start" class="go">▶ START BOT</button><button type="button" id="gb-stop" class="stop">■ STOP BOT</button></div>' +
      '<div class="foot">Keys never leave the bot server: it reads BINANCE_API_KEY / BINANCE_SECRET_KEY (+ optional FUTURES_*, TELEGRAM_*) from its own environment. Start sends only these form fields to the bot\'s /api/start — with keys set on the bot server that places REAL orders. Limits are set by the bot from live price ± distance at start.</div></form>', new Date().toISOString(), true);
    $("#priceSource").value = S.src;
    $("#gb-form").oninput = () => { const o = {}; ["distance", "avgSellSpacing", "avgBuySpacing", "targetSpread", "qtyPerStep", "hedgePct", "hedgeThreshold"].forEach(k => o[k] = $("#" + k).value); localStorage.setItem("gb.cfg", JSON.stringify(o)); S.src = $("#priceSource").value; localStorage.setItem("gb.src", S.src); const ns = $("#symbol").value.trim().toUpperCase().replace(/[^A-Z0-9]/g, ""); if (ns && ns !== S.sym) { S.sym = ns; localStorage.setItem("gb.sym", ns); } drawLimits(); S.kl && drawLadder(); };
    $("#symbol").onchange = () => loadMarket();
    $("#gb-start").onclick = start; $("#gb-stop").onclick = stop;
  }
  function ccxtSym() { const base = S.sym.replace(/USDT$/, ""), v = $("#priceSource").value; return v === "binance_futures" ? base + "/USDT:USDT" : v === "binance_coinm" ? base + "/USD:" + base : base + "/USDT"; }
  async function start() {
    if (!S.online) return alert("Bot backend is offline — nothing was sent.");
    if (!confirm("Send this configuration to the grid bot and START it?\n\nIf Binance keys are set on the bot server this places REAL orders on " + $("#priceSource").selectedOptions[0].text + " for " + S.sym + ".")) return;
    const body = { priceSource: $("#priceSource").value, symbol: ccxtSym(), distance: $("#distance").value, avgSellSpacing: $("#avgSellSpacing").value, avgBuySpacing: $("#avgBuySpacing").value, targetSpread: $("#targetSpread").value, qtyPerStep: $("#qtyPerStep").value, hedgeEnabled: $("#hedgeEnabled").checked, hedgePct: $("#hedgeEnabled").checked ? parseFloat($("#hedgePct").value) || 80 : 0, hedgeThreshold: $("#hedgeEnabled").checked ? parseFloat($("#hedgeThreshold").value) || 1 : 1 };
    try { const r = await fetch(API + "/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); const d = await r.json().catch(() => ({})); alert(r.ok ? "Bot started. Upper " + d.upperLimit + " / lower " + d.lowerLimit : "Bot refused: " + (d.error || r.status)); loadBot(); } catch (e) { alert("Network error: " + e.message); }
  }
  async function stop() { if (!S.online) return; if (!confirm("STOP the grid bot? (its own stop routine runs; open orders are handled by the bot)")) return; try { const r = await fetch(API + "/stop", { method: "POST" }); const d = await r.json().catch(() => ({})); alert(r.ok ? "Stop sent." : "Bot refused: " + (d.error || r.status)); loadBot(); } catch (e) { alert(e.message); } }
  async function loadBot() {
    try {
      const r = await fetch(API + "/status", { cache: "no-store" }); if (!r.ok) throw new Error("HTTP " + r.status + (r.status === 503 ? " (awaiting bot host + Binance keys)" : "")); const b = await r.json(); S.bot = b; S.online = true;
      $("#gb-status").innerHTML = '<span class="dot ' + (b.running ? "ok" : "stale") + '"></span> BOT BACKEND ONLINE · ' + (b.running ? '<b class="up">RUNNING</b>' : '<b class="am">IDLE</b>');
      drawBot(); const rep = await fetch(API + "/report?period=" + S.period).then(x => x.json()).catch(() => null); drawRts(rep);
    } catch (e) {
      S.online = false; S.bot = null; $("#gb-status").innerHTML = '<span class="dot err"></span> BOT OFFLINE — ' + esc(e.message) + '. Market panels stay live; Start/Stop disabled.';
      ["gstats", "ghedge", "glog", "gacct"].forEach(id => U.put(id, '<div class="err">Bot backend offline (' + esc(e.message) + "). Awaiting the bot host and its Binance keys: once the host is running and linked, this panel fills in automatically. <a href=\"/grids/\" style=\"color:var(--tm-amber2)\">Open the Grid Bot console ▸</a></div>", null, false));
      U.put("grts", '<div class="err">No report while the bot backend is offline.</div>', null, false);
    }
    $("#gb-start").disabled = !S.online || (S.bot && S.bot.running); $("#gb-stop").disabled = !S.online || !(S.bot && S.bot.running);
    drawLadder(); drawTenants();
  }
  async function loadShock() {
    try { const d = await TM.fetchJson("/api/p/shock"); if (d.error) throw new Error(d.error); const z = d.shockZ || {}, c = v => v == null ? "—" : (v > 0 ? "+" : "") + v.toFixed(2), ok = b => '<span class="' + (b ? "up" : "dn") + '">' + (b ? "NORMAL" : "TRIPPED") + "</span>";
      U.put("gshock", '<div class="sh-grid"><div><small>MARKET</small><b class="' + (d.market === "NORMAL" ? "up" : d.market === "CAUTION" ? "am" : "dn") + '">' + d.market + '</b><div class="dim">VIX ' + (d.vix ?? "—") + " · VIX/VIX3M " + (d.vixTerm ?? "—") + '</div></div>' +
        '<div><small>METRIC 1 · SHOCK Z (SPY/QQQ)</small><div class="v">5m ' + c(z.z5) + " · 10m " + c(z.z10) + " · 15m " + c(z.z15) + "</div>" + ok(d.z1ok) + "</div>" +
        '<div><small>METRIC 2 · BREADTH WEAKNESS</small><div class="v">WEAK (&lt;−1%) ' + (d.weak ?? "—") + "% · RED " + (d.red ?? "—") + "%</div>" + ok(d.z2ok) + "</div>" +
        '<div><small>METRIC 3 · REBOUND FAILURE</small><div class="v">n=' + d.rebound.n + " · AVG " + (d.rebound.avg ?? "—") + " · WORST " + (d.rebound.worst ?? "—") + "</div>" + ok(d.z3ok) + "</div></div>", d.at, true);
      $("#f-gshock").textContent = "Shock Z = SPY/QQQ log-return over 5/10/15 one-minute bars ÷ (σ of today's 1-min returns × √n); tripped below −2. Breadth = share of " + d.universe + " large caps down > 1% (tripped ≥ 40%). Rebound = (last − day low) ÷ (prev close − day low) for names that fell ≥ 1%; tripped when the average < 0.33. NORMAL = none tripped, CAUTION = one, SHOCK = two or more. Source: " + d.source + ".";
    } catch (e) { U.fail("gshock", e.message); }
  }
  function drawTenants() {
    const b = S.bot, st = (b && b.stats) || {}, h = (b && b.hedge) || {}, sym = ($("#symbol") && $("#symbol").value) || S.sym || "—", f = v => v == null || !isFinite(v) ? "—" : TM.px(+v);
    U.put("gten", '<div class="tm-scroll"><table class="tm"><thead><tr><th class=l>Tenant</th><th class=l>Ticker</th><th class=l>Venue</th><th class=l>Status</th><th>LTP</th><th>Anchor</th><th>Lower</th><th>Upper</th><th>Open orders</th><th>Inventory</th><th>Round trips</th><th>P/L</th></tr></thead><tbody>' +
      '<tr><td class=l>Primary (this portal)</td><td class="l sym">' + esc(sym) + '</td><td class=l>Binance</td><td class=l>' + (S.online ? (b.running ? '<span class="badge green">RUNNING</span>' : '<span class="badge amber">IDLE</span>') : '<span class="badge red">OFFLINE</span>') + "</td><td>" + f(b && b.lastPrice) + "</td><td>" + f(b && b.entryPrice) + "</td><td>" + f(b && b.lowerLimit) + "</td><td>" + f(b && b.upperLimit) + "</td><td>" + (b && b.openOrders ? b.openOrders.length : "—") + "</td><td>" + f(h.spotInventory) + "</td><td>" + (st.totalRoundTrips ?? "—") + '</td><td class="' + TM.cls(st.totalPnl) + '">' + (st.totalPnl == null ? "—" : usd(st.totalPnl)) + "</td></tr></tbody></table></div>", new Date().toISOString(), S.online);
    $("#f-gten").textContent = "One row per bot backend wired to this portal (GRIDS_URL). Values come from the bot's /api/status; nothing is shown when the backend is offline.";
  }
  function drawBot() {
    const b = S.bot, s = b.stats || {}, at = new Date().toISOString(), kv = (k, v) => "<div>" + k + "</div><div>" + v + "</div>";
    U.put("gstats", '<div class="gb-big"><div><span>Live P&L</span><b class="' + TM.cls(s.totalPnl) + '">' + usd(s.totalPnl) + '</b></div><div><span>Round trips</span><b>' + (s.totalRoundTrips ?? 0) + '</b></div></div><div class="tm-kv">' + kv("Last price", f(b.lastPrice)) + kv("Entry price", f(b.entryPrice)) + kv("Upper / lower limit", f(b.upperLimit) + " / " + f(b.lowerLimit)) + kv("Buys / sells filled", (s.totalBuys ?? "—") + " / " + (s.totalSells ?? "—")) + kv("Buy avg / sell avg", f(s.buyAvg) + " / " + f(s.sellAvg)) + kv("Open orders", (b.openOrders || []).length) + kv("Pending round trips", (b.pendingRoundTrips || []).length) + "</div>", at, true);
    const h = b.hedge || {};
    U.put("ghedge", '<div class="tm-kv">' + kv("Hedge", h.enabled ? '<b class="up">ON</b> ' + esc(h.symbol || "") : '<span class="dim">OFF</span>') + kv("Spot inventory", f(h.spotInventory)) + kv("Short qty (current / target)", f(h.currentShortQty) + " / " + f(h.targetShortQty)) + kv("Last check / rebalance", tsf(h.lastCheckTs) + " / " + tsf(h.lastRebalanceTs)) + "</div>", at, true);
    U.put("glog", '<div class="gb-log">' + (b.logsRecent || []).map(l => { const t = typeof l === "string" ? l : (l.ts ? tsf(l.ts) + " " : "") + (l.msg || JSON.stringify(l)); return '<div class="' + (/error|fail/i.test(t) ? "dn" : /fill|filled/i.test(t) ? "up" : "") + '">' + esc(t) + "</div>"; }).join("") + "</div>", at, true);
    U.put("gacct", '<div class="tm-kv">' + kv("Account", '<button class="gb-mini" id="gb-acct">REFRESH BALANCES</button>') + '</div><div id="gb-acctv" class="dim" style="padding:6px 10px">Balances are read from Binance by the bot server on demand.</div>', at, true);
    $("#gb-acct").onclick = async () => { try { const a = await fetch(API + "/account").then(x => x.json()); $("#gb-acctv").innerHTML = '<div class="tm-kv">' + Object.entries(a).filter(([, v]) => typeof v !== "object").map(([k, v]) => kv(esc(k), esc(typeof v === "number" ? f(v, 2) : v))).join("") + "</div>"; } catch (e) { $("#gb-acctv").textContent = e.message; } };
  }
  function drawRts(rep) {
    const rts = (S.bot && S.bot.completedRoundTrips) || [];
    const sm = rep ? '<div class="gb-big"><div><span>P&L (' + S.period + ')</span><b class="' + TM.cls(rep.totalPnl ?? rep.pnl) + '">' + usd(rep.totalPnl ?? rep.pnl) + "</b></div><div><span>Trips</span><b>" + (rep.count ?? rep.roundTrips ?? rts.length) + "</b></div><div><span>Win rate</span><b>" + (rep.winRate != null ? (+rep.winRate).toFixed(0) + "%" : "—") + "</b></div></div>" : "";
    U.put("grts", sm + '<div class="tm-scroll"><table class="tm"><thead><tr><th class=l>Time</th><th>Buy</th><th>Sell</th><th>Qty</th><th>P&L</th></tr></thead><tbody>' + (rts.length ? rts.slice(0, 30).map(r => "<tr><td class=l>" + tsf(r.ts || r.closedAt || r.time) + "</td><td>" + f(r.buyPrice) + "</td><td>" + f(r.sellPrice) + "</td><td>" + f(r.qty, 3) + '</td><td class="' + TM.cls(r.pnl) + '">' + usd(r.pnl) + "</td></tr>").join("") : '<tr><td colspan=5 class="l dim">No completed round trips yet.</td></tr>') + "</tbody></table></div>", new Date().toISOString(), true);
  }
  async function loadMarket() {
    const sym = S.sym;
    try {
      const [t, k, d] = await Promise.all([fetch(MD + "/ticker/24hr?symbol=" + sym).then(r => r.json()), fetch(MD + "/klines?symbol=" + sym + "&interval=1m&limit=180").then(r => r.json()), fetch(MD + "/depth?symbol=" + sym + "&limit=12").then(r => r.json())]);
      if (t.code) throw new Error(t.msg || "unknown symbol"); S.tick = t; S.kl = k.map(x => ({ t: x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[5] })); S.depth = d; TM.report(true, new Date().toISOString());
      drawMarket(); drawBook(); drawLimits(); drawLadder();
    } catch (e) { U.fail("gmkt", "Binance public data for " + sym + ": " + e.message); }
  }
  function drawMarket() {
    const t = S.tick, at = new Date().toISOString(), p = +t.lastPrice, ch = +t.priceChangePercent;
    const b = $("#b-gmkt"); if (!b.querySelector("canvas")) b.innerHTML = '<div class="gb-q"></div><canvas class="gx-cv"></canvas>';
    b.querySelector(".gb-q").innerHTML = "<b>" + esc(t.symbol) + "</b> <span class=px>" + f(p, p < 10 ? 4 : 2) + '</span> <span class="' + TM.cls(ch) + '">' + TM.pct(ch) + '</span> <span class="dim">H ' + f(+t.highPrice, 2) + " · L " + f(+t.lowPrice, 2) + " · Vol " + TM.big(+t.quoteVolume) + " USDT · VWAP " + f(+t.weightedAvgPrice, 2) + "</span>";
    const c = b.querySelector("canvas"), W = b.clientWidth, H = 220, dpr = devicePixelRatio || 1; c.width = W * dpr; c.height = H * dpr; c.style.height = H + "px"; const x = c.getContext("2d"); x.setTransform(dpr, 0, 0, dpr, 0, 0); x.font = "10px IBM Plex Mono, monospace";
    const k = S.kl, lo = Math.min(...k.map(q => q.l)), hi = Math.max(...k.map(q => q.h)), Y = v => 8 + (hi - v) / (hi - lo || 1) * (H - 26), cw = (W - 60) / k.length;
    k.forEach((q, i) => { const X = i * cw + 2; x.strokeStyle = x.fillStyle = q.c >= q.o ? "#1fc97f" : "#ff4d52"; x.beginPath(); x.moveTo(X + cw / 2, Y(q.h)); x.lineTo(X + cw / 2, Y(q.l)); x.stroke(); x.fillRect(X + 0.5, Math.min(Y(q.o), Y(q.c)), Math.max(1, cw - 1), Math.max(1, Math.abs(Y(q.o) - Y(q.c)))); });
    const b2 = S.bot; [[b2 && b2.upperLimit, "UPPER", "#ff9f1a"], [b2 && b2.lowerLimit, "LOWER", "#ff9f1a"], [b2 && b2.entryPrice, "ENTRY", "#4fc3f7"]].forEach(([v, l, col]) => { if (!v || v < lo || v > hi) return; x.strokeStyle = col; x.setLineDash([4, 3]); x.beginPath(); x.moveTo(0, Y(v)); x.lineTo(W - 56, Y(v)); x.stroke(); x.setLineDash([]); x.fillStyle = col; x.fillText(l, 4, Y(v) - 2); });
    x.fillStyle = "#777"; x.textAlign = "right"; [hi, (hi + lo) / 2, lo].forEach(v => x.fillText(f(v, 2), W - 2, Y(v) + 3)); x.textAlign = "left"; x.fillText("1-min candles · last 3 h · Binance public data", 4, H - 4);
    U.setMeta("gmkt", at, true, '<span class="badge live">LIVE</span>');
  }
  function drawBook() {
    const d = S.depth, mx = Math.max(...d.bids.concat(d.asks).map(r => +r[1])), row = (r, side) => '<tr><td class="' + side + '">' + f(+r[0], +r[0] < 10 ? 4 : 2) + "</td><td>" + f(+r[1], 3) + '</td><td class="l"><i class="gb-bar ' + side + '" style="width:' + (+r[1] / mx * 100).toFixed(0) + '%"></i></td></tr>';
    const sp = +d.asks[0][0] - +d.bids[0][0];
    U.put("gbook", '<table class="tm gb-book"><thead><tr><th>Price</th><th>Size</th><th class=l>Depth</th></tr></thead><tbody>' + d.asks.slice().reverse().map(r => row(r, "dn")).join("") + '<tr class="gb-mid"><td colspan=3>spread ' + f(sp, 4) + " (" + (sp / +d.bids[0][0] * 1e4).toFixed(1) + " bp)</td></tr>" + d.bids.map(r => row(r, "up")).join("") + "</tbody></table>", new Date().toISOString(), true);
  }
  function drawLimits() { const p = S.tick && +S.tick.lastPrice, dd = parseFloat(($("#distance") || {}).value); if (S.bot && S.bot.upperLimit) { $("#gb-up").textContent = f(S.bot.upperLimit); $("#gb-lo").textContent = f(S.bot.lowerLimit); return; } $("#gb-up").textContent = p && dd ? f(p + dd) + " (preview)" : "live price + distance"; $("#gb-lo").textContent = p && dd ? f(p - dd) + " (preview)" : "live price − distance"; }
  function drawLadder() {
    const at = new Date().toISOString(), oo = (S.bot && S.bot.openOrders) || [];
    if (oo.length) { const sorted = oo.slice().sort((a, b) => b.price - a.price), lp = S.bot.lastPrice;
      U.put("gladder", '<div class="tm-scroll"><table class="tm"><thead><tr><th class=l>Side</th><th>Price</th><th>Qty</th><th>Dist</th><th class=l>Id</th></tr></thead><tbody>' + sorted.map(o => '<tr><td class="l ' + (o.side === "buy" ? "up" : "dn") + '">' + String(o.side).toUpperCase() + "</td><td>" + f(o.price) + "</td><td>" + f(o.amount ?? o.qty, 3) + "</td><td>" + (lp ? TM.pct((o.price / lp - 1) * 100) : "—") + '</td><td class="l dim">' + esc(String(o.id || "").slice(-8)) + "</td></tr>").join("") + "</tbody></table></div>", at, true, '<span class="badge amber">' + oo.length + " open</span>"); return; }
    const p = S.tick && +S.tick.lastPrice, g = k => parseFloat(($("#" + k) || {}).value), d = g("distance"), ss = g("avgSellSpacing"), bs = g("avgBuySpacing");
    if (!(p && d > 0 && ss > 0 && bs > 0)) { U.put("gladder", '<div class="wait">No open orders' + (S.online ? "" : " (bot offline)") + ". Enter distance and spacings to preview the ladder against the live price.</div>", at, true); return; }
    const rows = []; for (let i = 1; p + i * ss <= p + d && i <= 40; i++) rows.push(["SELL", p + i * ss]); rows.reverse(); rows.push(["LIVE", p]); for (let i = 1; p - i * bs >= p - d && i <= 40; i++) rows.push(["BUY", p - i * bs]);
    U.put("gladder", '<div class="foot" style="border:0">PREVIEW — levels at your spacings between live price ± distance. The bot computes and places the real grid on start.</div><div class="tm-scroll"><table class="tm"><thead><tr><th class=l>Level</th><th>Price</th><th>Dist</th></tr></thead><tbody>' + rows.map(([s, v]) => '<tr' + (s === "LIVE" ? ' class="gb-mid"' : "") + '><td class="l ' + (s === "BUY" ? "up" : s === "SELL" ? "dn" : "am") + '">' + s + "</td><td>" + f(v) + "</td><td>" + TM.pct((v / p - 1) * 100) + "</td></tr>").join("") + "</tbody></table></div>", at, true, '<span class="badge">preview</span>');
  }
  TM.extraPages = Object.assign(TM.extraPages || {}, { gridbot: page });
})();
