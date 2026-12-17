/* QuantSignal Terminal shell: command line, nav, ticker tape, live status. Also the small helper library (window.TM) used by the native pages. */
(function () {
  const TM = window.TM = window.TM || {};
  const $ = (s, r = document) => r.querySelector(s), esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  TM.esc = esc; TM.$ = $;
  const nf = (d) => new Intl.NumberFormat("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
  const f2 = nf(2), f0 = nf(0), f1 = nf(1), f4 = nf(4);
  TM.px = v => v == null || !isFinite(v) ? "—" : Math.abs(v) >= 1000 ? f2.format(v) : Math.abs(v) < 1 ? f4.format(v) : f2.format(v);
  TM.n = (v, d = 2) => v == null || !isFinite(v) ? "—" : nf(d).format(v);
  TM.pct = (v, d = 2) => v == null || !isFinite(v) ? "—" : (v > 0 ? "+" : "") + nf(d).format(v) + "%";
  TM.sgn = (v, d = 2) => v == null || !isFinite(v) ? "—" : (v > 0 ? "+" : "") + nf(d).format(v);
  TM.big = (v, pre = "") => { if (v == null || !isFinite(v)) return "—"; const a = Math.abs(v), s = v < 0 ? "-" : ""; return s + pre + (a >= 1e12 ? f2.format(a / 1e12) + "T" : a >= 1e9 ? f2.format(a / 1e9) + "B" : a >= 1e6 ? f2.format(a / 1e6) + "M" : a >= 1e3 ? f1.format(a / 1e3) + "K" : f0.format(a)); };
  TM.cls = v => v > 0 ? "up" : v < 0 ? "dn" : "";
  TM.et = (d = new Date(), sec = true) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", second: sec ? "2-digit" : undefined, hourCycle: "h23" }).format(d);
  TM.age = iso => { const s = (Date.now() - Date.parse(iso)) / 1000; return !isFinite(s) ? "—" : s < 90 ? Math.max(0, Math.round(s)) + "s" : s < 5400 ? Math.round(s / 60) + "m" : (s / 3600).toFixed(1) + "h"; };
  TM.spark = (vals, w = 100, h = 22, up) => {
    const v = (vals || []).filter(x => x != null && isFinite(x)); if (v.length < 2) return '<svg viewBox="0 0 ' + w + " " + h + '"></svg>';
    const mn = Math.min(...v), mx = Math.max(...v), r = mx - mn || 1, col = (up == null ? v[v.length - 1] >= v[0] : up) ? "#1fc97f" : "#ff4d52";
    const pts = v.map((y, i) => (i / (v.length - 1) * w).toFixed(1) + "," + (h - 2 - (y - mn) / r * (h - 4)).toFixed(1)).join(" ");
    return '<svg viewBox="0 0 ' + w + " " + h + '" preserveAspectRatio="none"><polyline fill="none" stroke="' + col + '" stroke-width="1.3" points="' + pts + '"/></svg>';
  };
  // ---- polling: every registered job runs immediately and then every 15 s while the tab is visible ----
  const jobs = [], INTERVAL = 15000; let nextAt = Date.now() + INTERVAL, started = false;
  TM.state = { lastOk: 0, lastTry: 0, fail: 0, session: null, source: "" };
  TM.report = (ok, at, session) => { TM.state.lastTry = Date.now(); if (ok) { TM.state.lastOk = at ? Date.parse(at) || Date.now() : Date.now(); TM.state.fail = 0; if (session) TM.state.session = session; } else TM.state.fail++; paint(); };
  // Reads JSON as text (Safari turns a non-JSON reply into "The string did not match the expected pattern") and keeps
  // this browser's last good copy of each feed: a cold start or a 502 shows the previous data instead of an empty panel.
  TM.fetchJson = async (url, ms = 25000) => {
    const key = "qs-tm:" + url, c = new AbortController(), t = setTimeout(() => c.abort(), ms);
    try {
      const r = await fetch(url, { cache: "no-store", credentials: "same-origin", signal: c.signal });
      if (r.status === 401) { location.href = "/"; throw new Error("signed out"); }
      const txt = await r.text(); let d;
      try { d = JSON.parse(txt); } catch { throw new Error("server busy (HTTP " + r.status + ")"); }
      if (!r.ok) throw new Error((d && d.error) || "HTTP " + r.status);
      if (txt.length < 1.5e6) { try { localStorage.setItem(key, txt); } catch {} }
      return d;
    } catch (e) {
      if (e.message === "signed out") throw e;
      let prev = null; try { prev = JSON.parse(localStorage.getItem(key) || "null"); } catch {}
      if (prev) { prev.__stale = e.message === "The operation was aborted." ? "timed out" : e.message; return prev; }
      throw e;
    } finally { clearTimeout(t); }
  };
  TM.poll = (fn, opts = {}) => { const j = { fn, busy: false, every: opts.every || 0, next: 0 }; jobs.push(j); run(j); if (!started) { started = true; setInterval(tick, 1000); document.addEventListener("visibilitychange", () => { if (!document.hidden) { nextAt = Date.now(); tick(); } }); } return j; };
  function run(j) { if (j.busy) return; j.busy = true; Promise.resolve().then(j.fn).catch(() => {}).finally(() => { j.busy = false; }); }
  function tick() { if (document.hidden) return; const now = Date.now(); jobs.forEach(j => { if (j.every && now >= (j.next || 0)) { j.next = now + j.every; run(j); } });
    if (now >= nextAt) { nextAt = now + INTERVAL; jobs.forEach(j => { if (!j.every) run(j); }); } paintCountdown(); }
  TM.refreshNow = () => { nextAt = Date.now() + INTERVAL; jobs.forEach(j => { if (j.every) j.next = Date.now() + j.every; run(j); }); };
  // Crypto trades 24/7 and prints every few seconds: ticker pages for -USD pairs and the tape's crypto re-read every 5 s.
  TM.cryptoTimer = (fn, isCrypto) => { let t = null; const arm = () => { clearTimeout(t); if (isCrypto()) t = setTimeout(async () => { if (!document.hidden) { try { await fn(); } catch (e) {} } arm(); }, 5000); }; arm(); };
  // ---- shell DOM ----
  const NAV = [["F1", "Dash", "/"], ["F2", "Early", "/early"], ["F3", "Flow", "/flow"], ["F4", "Risk", "/riskmon"], ["F5", "Map", "/map"], ["F6", "GEX", "/gex"], ["", "Macro", "/macro-blocks"], ["", "Gamma", "/zone"], ["", "Order flow", "/orderflow"], ["", "Strategies", "/contango-shield"], ["", "Planner", "/planner"], ["", "All pages", "/pages"]];
  const MENU = [["Terminal", [["Dashboard", "/"], ["Early-entry radar", "/early"], ["Options flow", "/flow"], ["Risk & model health", "/riskmon"]]],
    ["Macro", [["Macro fundamentals", "/macro"], ["Macro quants", "/macro-quants"], ["Macro blocks", "/macro-blocks"], ["Cohort review", "/cohorts"], ["Cohort strategies", "/cohort-strategies"]]],
    ["Gamma / flow", [["Gex — Zone monitor", "/zone"], ["Swing alerts", "/swing"], ["RVOL & order flow", "/orderflow"], ["Walls", "/walls"], ["Terrain map", "/terrain"], ["Tree", "/tree"], ["0DTE capped", "/0dte"], ["OMS (paper)", "/oms"]]],
    ["Strategies", [["Contango Shield", "/contango-shield"], ["Pullback-Squeeze", "/pullback-squeeze"], ["Structure planner", "/planner"], ["Plan", "/plan"], ["Fleet", "/fleet"], ["Grid", "/grid"], ["PnL", "/pnl"], ["Bots", "/bots"]]],
    ["Quant signals", [["Global news", "/news"], ["OSIT terminal ↗", "https://osit-terminal.onrender.com/#overview"]]],
    ["Other dashboards", [["Stat-arb (SpreadGrid)", "https://totals-hans-that-refined.trycloudflare.com/statarb"], ["OSIT terminal", "https://osit-terminal.onrender.com/#overview"], ["Grids bot", "/grids/"], ["Source health", "/health/sources"], ["Sign out", "/logout"]]]];
  const FUNCS = [["MAP", "/map", "Options flow map"], ["GEX", "/gex", "Strike map (GEX/DEX)"], ["BOTS", "/gridbot", "2000-series grid bot"], ["PORTAL", "/pages", "Dashboard portal"], ["DASH", "/", "Dashboard"], ["EARLY", "/early", "Early-entry radar"], ["FLOW", "/flow", "Options flow"], ["RISK", "/riskmon", "Risk & model health"], ["MACRO", "/macro-blocks", "Macro blocks"], ["ZONE", "/zone", "Gamma zone monitor"], ["GEX", "/swing", "Swing alerts"], ["OMS", "/oms", "Paper OMS"], ["PLAN", "/planner", "Structure planner"], ["NEWS", "/news", "Global news"], ["PAGES", "/pages", "All pages"]];
  function build() {
    if ($("#tm-top")) return;
    const path = location.pathname.replace(/\/$/, "") || "/";
    const top = document.createElement("div"); top.id = "tm-top";
    top.innerHTML = '<div class="tm-bar"><a class="tm-logo" href="/" title="QuantSignal Terminal">QS&nbsp;TERMINAL</a>' +
      '<div class="tm-cmd"><input id="tm-cmd" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" enterkeyhint="go" placeholder="Ticker or function (NVDA, FLOW…) ⏎" aria-label="Ticker or function search"><div class="tm-sug" id="tm-sug" role="listbox"></div></div>' +
      '<div class="tm-status"><span class="opt" id="tm-clock">--:--:--</span><span class="opt dim">ET</span><span class="tm-sess" id="tm-sess">—</span><span class="tm-led" id="tm-led"></span><span id="tm-upd" title="Last successful data refresh"><b>—</b></span><span class="opt dim" id="tm-next"></span><button class="tm-btn" id="tm-menu-b" aria-label="Menu">MENU</button></div></div>' +
      '<nav class="tm-nav" id="tm-nav">' + NAV.map(n => '<a href="' + n[2] + '"' + (path === n[2] ? ' class="on"' : "") + ">" + (n[0] ? "<kbd>" + n[0] + "</kbd>" : "") + n[1] + "</a>").join("") + "</nav>" +
      '<div class="tm-tape" aria-label="Ticker tape"><div class="tm-tape-in" id="tm-tape"><span class="tm-t dim">loading live quotes…</span></div></div>';
    document.body.insertBefore(top, document.body.firstChild);
    const menu = document.createElement("div"); menu.className = "tm-menu"; menu.id = "tm-menu";
    menu.innerHTML = '<div class="tm-menu-in">' + MENU.map(g => "<h4>" + g[0] + "</h4>" + g[1].map(l => '<a href="' + l[1] + '"' + (/^http/.test(l[1]) ? ' target="_blank" rel="noopener"' : "") + ">" + l[0] + "</a>").join("")).join("") + "</div>";
    document.body.appendChild(menu);
    const dq = document.createElement("div"); dq.className = "tm-dq";
    dq.innerHTML = "<b>DATA QUALITY</b> Quotes: Yahoo Finance; US stocks/ETFs/crypto seconds-lag, incl. pre-/after-hours prints; the <span class=\"dly\">D#</span> tag is the age in minutes of the last print (VIX/indices ~15 min, futures/dollar ~10 min) · Options flow: Nasdaq chain, delayed ~15 min, cached ≤3 min · Daily candles/levels: completed bars + live quote · Treasury/FRED: end-of-day · Not tick data, not investment advice.";
    document.body.appendChild(dq);
    $("#tm-menu-b").onclick = () => menu.classList.add("on"); menu.onclick = e => { if (e.target === menu) menu.classList.remove("on"); };
    initCmd(); setInterval(paintClock, 1000); paintClock(); paint();
    document.addEventListener("keydown", e => { if (e.key === "/" && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) { e.preventDefault(); $("#tm-cmd").focus(); $("#tm-cmd").select(); } if (e.key === "Escape") { menu.classList.remove("on"); $("#tm-cmd").blur(); } const fk = /^F([1-9])$/.exec(e.key), nv = fk && NAV.find(n => n[0] === e.key); if (nv && !e.altKey && !e.metaKey && !e.ctrlKey) { e.preventDefault(); location.href = nv[2]; } });
    // a page that is not a native terminal page gets its own tape feed
    TM.poll(tapeJob);
    TM.cryptoTimer(async () => { try { const d = await TM.fetchJson("/api/t/tape"); if ((d.quotes || []).some(q => q && /-USD$/.test(q.s))) { lastTapeFeed = Date.now(); drawTape(d.quotes); } } catch (e) {} }, () => true);
  }
  let lastTapeFeed = 0;
  TM.setTape = quotes => { lastTapeFeed = Date.now(); drawTape(quotes); };
  async function tapeJob() { if (Date.now() - lastTapeFeed < 20000) return; try { const d = await TM.fetchJson("/api/t/tape"); TM.report(true, d.at, d.session); lastTapeFeed = Date.now(); drawTape(d.quotes); } catch (e) { TM.report(false); } }
  const TAPE_ORDER = ["SPY", "QQQ", "IWM", "DIA", "^VIX", "^TNX", "DX-Y.NYB", "GC=F", "CL=F", "BTC-USD", "NVDA", "AAPL", "MSFT", "AMZN", "META", "GOOGL", "TSLA", "AVGO", "AMD", "NFLX", "JPM", "XOM", "LLY", "COIN"];
  const LABEL = { "^VIX": "VIX", "^TNX": "US10Y", "DX-Y.NYB": "DXY", "GC=F": "GOLD", "CL=F": "WTI", "BTC-USD": "BTC" };
  function drawTape(quotes) {
    const by = {}; (quotes || []).forEach(q => { if (q && q.last != null) by[q.s] = q; });
    const items = TAPE_ORDER.filter(s => by[s]).map(s => { const q = by[s], c = q.pct; return '<a class="tm-t" href="/t/' + encodeURIComponent(s) + '"><b>' + (LABEL[s] || s) + (q.dly ? '<i class="dly" title="delayed ' + q.dly + ' min">D' + q.dly + "</i>" : "") + "</b><span>" + TM.px(q.last) + '</span><span class="' + TM.cls(c) + '">' + (c == null ? "" : (c > 0 ? "▲" : c < 0 ? "▼" : "") + TM.pct(c)) + "</span></a>"; }).join("");
    if (!items) return; const el = $("#tm-tape"); if (el) el.innerHTML = items + items;
  }
  function paintClock() { const c = $("#tm-clock"); if (c) c.textContent = TM.et(); }
  function paintCountdown() { const n = $("#tm-next"); if (n) n.textContent = document.hidden ? "paused" : "↻ " + Math.max(0, Math.ceil((nextAt - Date.now()) / 1000)) + "s"; }
  function paint() {
    const led = $("#tm-led"), upd = $("#tm-upd"), sess = $("#tm-sess"); if (!led) return;
    const age = TM.state.lastOk ? (Date.now() - TM.state.lastOk) / 1000 : 1e9, st = TM.state.session && TM.state.session.state;
    const live = st === "REGULAR" || st === "EXTENDED";
    led.className = "tm-led " + (TM.state.fail >= 2 || age > 180 ? "err" : age > (live ? 45 : 400) ? "stale" : "ok");
    upd.innerHTML = TM.state.lastOk ? "UPD <b>" + TM.et(new Date(TM.state.lastOk)) + "</b>" : "<b>connecting…</b>";
    upd.title = TM.state.fail ? "Last refresh failed " + TM.state.fail + "×; showing last good data" : "Last successful refresh";
    sess.textContent = st === "REGULAR" ? "US OPEN" : st === "EXTENDED" ? "EXT HRS" : st ? "US CLOSED" : "—"; sess.className = "tm-sess " + (st === "REGULAR" ? "open" : st === "EXTENDED" ? "ext" : "");
  }
  setInterval(paint, 1000);
  function initCmd() {
    const inp = $("#tm-cmd"), box = $("#tm-sug"); let items = [], sel = -1, timer, seq = 0;
    const go = (sym) => { if (!sym) return; const f = FUNCS.find(x => x[0] === sym.toUpperCase()); location.href = f ? f[1] : "/t/" + encodeURIComponent(sym.toUpperCase()); };
    const draw = () => { box.innerHTML = items.map((it, i) => '<div data-i="' + i + '" class="' + (i === sel ? "sel" : "") + '"><b>' + esc(it.k) + "</b><span>" + esc(it.name) + "</span><i>" + esc(it.tag) + "</i></div>").join(""); box.classList.toggle("on", items.length > 0); };
    inp.addEventListener("input", () => { const q = inp.value.trim(); clearTimeout(timer); if (!q) { items = []; draw(); return; }
      const fn = FUNCS.filter(f => f[0].startsWith(q.toUpperCase())).map(f => ({ k: f[0], name: f[2], tag: "FUNCTION", go: f[1] })); items = fn; sel = fn.length ? 0 : -1; draw();
      const my = ++seq; timer = setTimeout(async () => { try { const d = await TM.fetchJson("/api/t/search?q=" + encodeURIComponent(q), 8000); if (my !== seq) return; const syms = (d.results || []).map(r => ({ k: r.s, name: r.name, tag: r.type + (r.ex ? " · " + r.ex : ""), go: "/t/" + encodeURIComponent(r.s) })); items = fn.concat(syms); if (sel < 0 && items.length) sel = 0; draw(); } catch (e) { /* offline search: Enter still opens the typed ticker */ } }, 160); });
    inp.addEventListener("keydown", e => { if (e.key === "ArrowDown") { e.preventDefault(); sel = Math.min(items.length - 1, sel + 1); draw(); } else if (e.key === "ArrowUp") { e.preventDefault(); sel = Math.max(0, sel - 1); draw(); }
      else if (e.key === "Enter") { e.preventDefault(); const typed = inp.value.trim(), exact = items.find(i => i.k === typed.toUpperCase()), it = exact || items[sel]; if (it) location.href = it.go; else go(typed); } });
    box.addEventListener("mousedown", e => { const d = e.target.closest("div[data-i]"); if (d) location.href = items[+d.dataset.i].go; });
    document.addEventListener("click", e => { if (!e.target.closest(".tm-cmd")) box.classList.remove("on"); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", build); else build();
})();
