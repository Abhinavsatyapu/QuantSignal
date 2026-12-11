// QuantSignal Terminal (ChatGPT version) behind a password.
// ./site holds the ChatGPT site's own files, unchanged. Every /api/* request is passed through, unchanged, to the
// ChatGPT backend (UPSTREAM), so pages behave exactly as on ChatGPT. Password: OWNER_PASSWORD (Render env var).
// Env vars (never hard-code secrets):
//   OWNER_PASSWORD or APP_PASSWORD — portal sign-in
//   ALPACA_KEY_ID, ALPACA_SECRET_KEY — optional; chains prefer Alpaca, else Nasdaq/Yahoo/Cboe. Orders stay on the paper host.
//   ALPACA_OPTIONS_FEED, ALPACA_STOCK_FEED, ALPACA_ENV — optional feed names. ALPACA_ENV=live does not enable live orders.
//   UW_API_KEY — optional Unusual Whales flow. Without it, OFI says "not configured" and a SPY price proxy is labeled as such.
//   DATABASE_URL — optional Neon/Postgres. Zone history, OMS, and the paper ledger persist here. Without it, JSON under DATA_DIR.
//   DATA_DIR — last-good public-feed cache (default /tmp/data). Ephemeral on Render; lost on a new instance.
//   ALPHAVANTAGE_API_KEY — optional bulk quotes and the regime endpoint
//   GRIDS_URL, GRIDS_PORTAL_KEY — link the grids bot. The panels load on open.
//   OMS_BROKER=sim — force the built-in paper broker even when Alpaca keys are set
//   UPSTREAM — ChatGPT data service for routes this server does not answer itself
const http = require("http"), tapi = require("./terminal-api"), mapi = require("./map-api"), papi = require("./parity-api"), { Readable } = require("stream"), zone = require("./zone"), books = require("./books"), dte = require("./dte-run"), terrain = require("./terrain"), flow = require("./flow"), tree = require("./tree"), portal = require("./portal-live"), keyless = require("./keyless"), omsMod = require("./oms/routes"), plannerChain = require("./planner-chain"), plannerMath = require("./site/planner-math.js"), newsMod = require("./news-feeds"), store = require("./store"), strategies = require("./strategies"), fs = require("fs"), path = require("path"), crypto = require("crypto");
const oms = omsMod.create({ log: m => console.log(new Date().toISOString(), m) });
const PORT = process.env.PORT || 3000, SITE = path.join(__dirname, "site");
const PASSWORD = process.env.OWNER_PASSWORD || process.env.APP_PASSWORD || "";
const USERNAME = process.env.OWNER_USERNAME || "admin";
const UPSTREAM = new URL(process.env.UPSTREAM || "https://quant-signal-frontend.satyapuabhinav1609.chatgpt.site");
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const DAYS = 365, fails = new Map();
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".ico": "image/x-icon", ".woff2": "font/woff2", ".pdf": "application/pdf", ".txt": "text/plain" };
const KEY = crypto.createHash("sha256").update(SECRET + "|" + PASSWORD).digest();   // new password => old logins stop working
const sign = v => v + "." + crypto.createHmac("sha256", KEY).update(v).digest("hex");
const valid = c => { if (!c) return false; const i = c.lastIndexOf("."); const v = c.slice(0, i);
  const ok = c.length === sign(v).length && crypto.timingSafeEqual(Buffer.from(c), Buffer.from(sign(v))); return ok && Number(v) > Date.now(); };
const cookie = req => Object.fromEntries((req.headers.cookie || "").split(";").map(s => s.trim().split("=")).filter(a => a[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join("="))]));
const eq = (a, b) => { const x = crypto.createHash("sha256").update(a).digest(), y = crypto.createHash("sha256").update(b).digest(); return crypto.timingSafeEqual(x, y); };
const sec = { "X-Frame-Options": "SAMEORIGIN", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" };
function sourcePage(report) {
  const esc = s => String(s ?? "").replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  const rows = (report.feeds || []).map(f => `<tr><td>${esc(f.name)}</td><td>${f.ok ? "up" : "down"}</td><td>${esc(f.detail)}</td><td>${f.ms == null ? "" : f.ms + " ms"}</td><td>${esc(f.error || "")}</td></tr>`).join("") || `<tr><td colspan="5">No feed has been checked yet.</td></tr>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Source health</title>
<style>body{margin:0;background:#0b0f14;color:#e7edf5;font:14px/1.45 ui-sans-serif,system-ui,sans-serif}main{max-width:980px;margin:0 auto;padding:24px}table{width:100%;border-collapse:collapse}td,th{padding:8px;border-bottom:1px solid #243041;text-align:left}th{color:#8b97a8;font-size:12px;letter-spacing:.06em;text-transform:uppercase}.up{color:#3dce86}.down{color:#ff8d96}</style></head>
<body><main><h1>Source health</h1><p>Checked ${esc(report.at)}. Nasdaq is the primary quote, chart, and option source. Yahoo is the fallback. This page does not require a sign-in.</p>
<table><thead><tr><th>Feed</th><th>Status</th><th>Detail</th><th>Time</th><th>Error</th></tr></thead><tbody>${rows.replace(/<td>up<\/td>/g, '<td class="up">up</td>').replace(/<td>down<\/td>/g, '<td class="down">down</td>')}</tbody></table>
<p><a href="/health/sources?format=json" style="color:#9ec0ff">JSON</a></p></main></body></html>`;
}
async function sourceHealth(req, res) {
  try {
    const url = new URL(req.url, "http://x");
    const report = await keyless.probe();
    if (url.searchParams.get("format") === "json" || (req.headers.accept || "").includes("application/json")) {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      return res.end(JSON.stringify(report));
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(sourcePage(report));
  } catch (e) {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ error: e.message, feeds: [] }));
  }
}
const login = (msg = "") => `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>QuantSignal Terminal · Sign in</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#050505;color:#d8d8d8;font:13px/1.5 "IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace}
form{width:min(360px,90vw);background:#0b0b0b;border:1px solid #3a2a0a;padding:26px;display:grid;gap:12px;box-shadow:0 0 40px #000}
.brand{display:inline-block;background:#f5a623;color:#000;font-weight:700;letter-spacing:.08em;padding:3px 8px;font-size:12px;width:max-content}
h1{margin:0;font-size:15px;color:#f5a623;letter-spacing:.06em}p{margin:0;color:#8a8a8a;font-size:12px}label{color:#f5a623;font-size:10px;letter-spacing:.1em;text-transform:uppercase;margin-bottom:-6px}
input{font:inherit;padding:10px 12px;border:1px solid #2a2a2a;background:#000;color:#fff}input:focus{outline:none;border-color:#f5a623}
button{font:inherit;font-weight:700;letter-spacing:.08em;padding:10px;border:1px solid #f5a623;background:#f5a623;color:#000;cursor:pointer}.e{color:#ff5c5c}.foot{font-size:10px;color:#5a5a5a;border-top:1px solid #1d1d1d;padding-top:10px}</style></head>
<body><form method="post" action="/login"><span class="brand">QS TERMINAL</span><h1>Sign in</h1><p>Private dashboard. Enter your username and password.</p>
<label for="user">Username</label><input id="user" name="username" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" autofocus required>
<label for="pw">Password</label><input id="pw" name="password" type="password" autocomplete="current-password" required>
${msg ? `<p class="e">${msg}</p>` : ""}<button type="submit">SIGN IN ⏎</button><div class="foot">Market data is delayed where noted in the terminal. Not investment advice.</div></form></body></html>`;


// ---- Grids — Market making bot, served under /grids on the portal (portal sign-in, server-to-server key) ----
const GRIDS_URL = (process.env.GRIDS_URL || "https://grids-market-making-bot.onrender.com").replace(/\/$/, ""), GRIDS_KEY = process.env.GRIDS_PORTAL_KEY || "";
const GRIDS_SHIM = `<script>/* live updates by polling (the portal does not proxy websockets) */(function(){class PollWS{constructor(){this.readyState=0;this.seen=null;this.first=true;setTimeout(()=>{this.readyState=1;this.onopen&&this.onopen({});this.tick()},30)}
async tick(){try{const s=await fetch('/grids/api/status',{cache:'no-store'});if(s.ok){const d=await s.json();this.onmessage&&this.onmessage({data:JSON.stringify({type:'state',data:d})})}
const l=await fetch('/grids/api/logs',{cache:'no-store'});if(l.ok){const a=await l.json(),fresh=[];for(const e of a){if(this.seen&&e.ts===this.seen.ts&&e.msg===this.seen.msg)break;fresh.push(e)}if(a[0])this.seen=a[0];if(this.first){fresh.splice(40);this.first=false}
fresh.reverse().forEach(e=>this.onmessage&&this.onmessage({data:JSON.stringify({type:'log',data:e})}))}}catch(e){}setTimeout(()=>this.tick(),document.hidden?10000:3000)}
send(){}close(){}addEventListener(t,f){this['on'+t]=f}}window.WebSocket=PollWS;
document.addEventListener('DOMContentLoaded',()=>{setTimeout(()=>{if(typeof refreshAccountPnl==='function')refreshAccountPnl();const src=document.getElementById('priceSource');if(typeof loadSymbols==='function'&&src)loadSymbols(src.value);},400);});})();</script>`;
async function gridsProxy(req, res, url) {
  const sub = url.pathname.slice("/grids".length) || "/";
  if (!GRIDS_KEY) { res.writeHead(503, { "Content-Type": "text/html; charset=utf-8" }); return res.end('<p style="font:15px system-ui;padding:20px">Grids is not linked yet: set the same <b>GRIDS_PORTAL_KEY</b> on this service and on grids-market-making-bot in Render.</p>'); }
  if (!(sub === "/" || sub === "/index.html" || sub.startsWith("/api/"))) { res.writeHead(404); return res.end(); }
  let body; if (req.method === "POST") { const chunks = []; for await (const c of req) { chunks.push(c); if (chunks.reduce((n, x) => n + x.length, 0) > 65536) { res.writeHead(413); return res.end(); } } body = Buffer.concat(chunks); }
  try {
    const r = await fetch(GRIDS_URL + sub + url.search, { method: req.method, body, redirect: "manual", signal: AbortSignal.timeout(90000),
      headers: { "x-portal-key": GRIDS_KEY, "content-type": req.headers["content-type"] || "application/json", ...(req.headers["x-gb"] ? { "x-gb": req.headers["x-gb"] } : {}) } });
    const type = r.headers.get("content-type") || "application/octet-stream", head = { "Content-Type": type, "Cache-Control": "no-store", "X-Frame-Options": "SAMEORIGIN" };
    if (type.includes("text/html")) {
      let html = await r.text();
      html = html.replace(/(["'`])\/api\//g, "$1/grids/api/").replace("<head>", "<head>" + GRIDS_SHIM);
      res.writeHead(r.status, head); return res.end(html);
    }
    res.writeHead(r.status, head); res.end(Buffer.from(await r.arrayBuffer()));
  } catch (e) { res.writeHead(502, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Grids bot unreachable (it may be waking up — try again in a minute): " + e.message })); }
}
// short cache in front of the data service: fewer 429s, prices stay fresh (stream endpoints are never cached)
const UP_TTL = [[/^\/api\/stocks$/, 10e3], [/^\/api\/news$/, 120e3], [/^\/api\/option-universe$/, 6 * 3600e3], [/^\/api\/hyperliquid$/, 15e3]];
const upCache = new Map();
const upInflight = new Map();
let hlPauseUntil = 0;
function upTtl(url, method, body) {
  if (url.pathname.startsWith("/api/stream")) return 0;
  if (url.pathname === "/api/hyperliquid" && body && /candleSnapshot/.test(String(body))) return 120e3;
  const hit = UP_TTL.find(([re]) => re.test(url.pathname));
  if (!hit) return 0;
  return method === "GET" || url.pathname === "/api/hyperliquid" ? hit[1] : 0;
}
async function proxy(req, res, url) {
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (!["host", "cookie", "connection", "content-length", "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "x-real-ip", "forwarded", "origin", "referer", "accept-encoding"].includes(k)) headers[k] = v;
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 120000);
  res.on("close", () => { if (!res.writableEnded) ctl.abort(); });
  try {
    let body;
    if (!["GET", "HEAD"].includes(req.method)) {
      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > 5e6) throw new Error("request too large"); chunks.push(c); }
      body = Buffer.concat(chunks);
    }
    const ttl = upTtl(url, req.method, body), key = ttl ? req.method + " " + url.pathname + url.search + " " + (body ? crypto.createHash("sha1").update(body).digest("hex") : "") : null;
    const fresh = key && upCache.get(key);
    if (fresh && Date.now() - fresh.at < ttl) { res.writeHead(fresh.status, { "Content-Type": fresh.type, "Cache-Control": "no-store", "X-QS-Cache": "hit" }); return res.end(fresh.buf); }
    if (key && upInflight.has(key)) {
      const shared = await upInflight.get(key);
      res.writeHead(shared.status, { "Content-Type": shared.type, "Cache-Control": "no-store", "X-QS-Cache": "join" });
      return res.end(shared.buf);
    }
    if (url.pathname === "/api/hyperliquid" && hlPauseUntil > Date.now() && fresh) {
      res.writeHead(fresh.status, { "Content-Type": fresh.type, "Cache-Control": "no-store", "X-QS-Cache": "backoff" });
      return res.end(fresh.buf);
    }
    const run = (async () => {
      const r = await fetch(new URL(url.pathname + url.search, UPSTREAM), { method: req.method, headers, signal: ctl.signal, body });
      if (r.status === 429) hlPauseUntil = Date.now() + 8000;
      if (!key) return { stream: r };
      const buf = Buffer.from(await r.arrayBuffer()), type = r.headers.get("content-type") || "application/json";
      if (r.ok) { const row = { at: Date.now(), status: r.status, type, buf }; upCache.set(key, row); if (upCache.size > 500) upCache.delete(upCache.keys().next().value); return row; }
      if ((r.status === 429 || r.status >= 500) && fresh) return { ...fresh, stale: true };
      return { at: Date.now(), status: r.status, type, buf };
    })();
    if (key) upInflight.set(key, run);
    const done = await run.finally(() => { if (key) upInflight.delete(key); });
    if (done.stream) {
      const r = done.stream, h = {};
      r.headers.forEach((v, k) => { if (!["set-cookie", "content-encoding", "content-length", "transfer-encoding", "connection"].includes(k)) h[k] = v; });
      res.writeHead(r.status, { ...h, "Cache-Control": "no-store" });
      if (r.body) Readable.fromWeb(r.body).on("error", () => res.end()).pipe(res); else res.end();
      return;
    }
    res.writeHead(done.status, { "Content-Type": done.type, "Cache-Control": "no-store", ...(done.stale ? { "X-QS-Cache": "stale" } : {}) });
    res.end(done.buf);
  } catch (e) {
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Data service unreachable: " + (e.name === "AbortError" ? "timed out" : e.message) }));
  } finally { clearTimeout(timer); }
}
let newsCache = null;
async function newsFeeds(req, res) {
  try {
    if (!newsCache || Date.now() - newsCache.at > 10 * 60e3) newsCache = { at: Date.now(), body: await newsMod.load() };
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(newsCache.body));
  } catch (e) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ fetchedAt: new Date().toISOString(), feeds: [], error: e.message }));
  }
}
function paperLedger(req, res) {
  const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };
  if (req.method === "GET") {
    return store.loadCache().then(saved => {
      const row = saved["paper-ledger"];
      send(200, { state: row && row.data || null, savedAt: row && row.at || null, store: store.mode() });
    }).catch(e => send(200, { state: null, error: e.message, store: store.mode() }));
  }
  if (req.method !== "POST") return send(405, { error: "POST the ledger" });
  let body = "";
  req.on("data", c => { body += c; if (body.length > 2e6) req.destroy(); });
  req.on("end", async () => {
    try {
      const parsed = JSON.parse(body || "{}");
      if (!parsed.state || parsed.state.version !== 1) return send(400, { error: "expected a paper ledger state" });
      await store.saveCache("paper-ledger", parsed.state, Date.now());
      send(200, { ok: true, store: store.mode(), savedAt: Date.now() });
    } catch (e) { send(400, { error: e.message }); }
  });
}

// ---------------- Alpha Vantage (live US stock quotes) ----------------
// Key stays on the server (ALPHAVANTAGE_API_KEY). One cached snapshot is shared by every open page, so a refresh
// costs at most ceil(symbols/100) bulk calls per AV_TTL seconds regardless of how many tabs are open.
const AV_KEY = process.env.ALPHAVANTAGE_API_KEY || "";
const AV_BASE = process.env.AV_BASE || "https://www.alphavantage.co/query";
const AV_TTL = Math.max(15, Number(process.env.AV_TTL || 30)) * 1000;
let avEntitlement = process.env.AV_ENTITLEMENT || "realtime";      // falls back to "delayed" if realtime isn't on the plan
const avCache = new Map();                                         // symbol -> {quote, at}
let avLastError = "", avLastAt = 0, avInflight = null;
const num = v => { const n = Number(String(v ?? "").replace("%", "")); return Number.isFinite(n) ? n : null; };
async function avCall(params) {
  const u = new URL(AV_BASE); for (const [k, v] of Object.entries({ ...params, apikey: AV_KEY })) if (v) u.searchParams.set(k, v);
  const r = await fetch(u, { signal: AbortSignal.timeout(20000) }); const j = await r.json();
  const note = j.Information || j.Note || j["Error Message"] || (j.message && !j.data ? j.message : "");
  return { j, note: note ? String(note) : "" };
}
function normBulk(x) {
  const price = num(x.close ?? x.price), prev = num(x.previous_close);
  return { symbol: String(x.symbol || "").toUpperCase(), price, prevClose: prev, change: num(x.change) ?? (price != null && prev != null ? price - prev : null),
           changePct: num(x.change_percent) ?? (price != null && prev ? (price / prev - 1) * 100 : null), volume: num(x.volume),
           time: x.timestamp || null, extended: x.extended_hours_quote != null ? num(x.extended_hours_quote) : null };
}
async function avRefresh(symbols) {
  const fresh = symbols.filter(s => { const c = avCache.get(s); return !c || Date.now() - c.at > AV_TTL; });
  for (let i = 0; i < fresh.length; i += 100) {
    const batch = fresh.slice(i, i + 100);
    let { j, note } = await avCall({ function: "REALTIME_BULK_QUOTES", symbol: batch.join(","), entitlement: avEntitlement });
    if (!Array.isArray(j.data) && avEntitlement === "realtime" && /entitle|realtime|real-time/i.test(note)) {
      avEntitlement = "delayed"; ({ j, note } = await avCall({ function: "REALTIME_BULK_QUOTES", symbol: batch.join(","), entitlement: avEntitlement }));
    }
    if (!Array.isArray(j.data)) { avLastError = note || "Alpha Vantage returned no data"; throw new Error(avLastError); }
    const now = Date.now();
    for (const x of j.data) { const q = normBulk(x); if (q.symbol && q.price != null) avCache.set(q.symbol, { quote: q, at: now }); }
    for (const s of batch) if (!avCache.has(s)) avCache.set(s, { quote: { symbol: s, price: null, missing: true }, at: now });
  }
  avLastError = ""; avLastAt = Date.now();
}
async function avQuotes(req, res, url) {
  const send = (code, body) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); };
  if (!AV_KEY) return send(503, { error: "Alpha Vantage key not set. Add ALPHAVANTAGE_API_KEY in Render → Environment." });
  const symbols = [...new Set(String(url.searchParams.get("symbols") || "").toUpperCase().split(",").map(s => s.trim()).filter(s => /^[A-Z][A-Z0-9.\-]{0,9}$/.test(s)))].slice(0, 400);
  if (!symbols.length) return send(400, { error: "Pass ?symbols=TSLA,NVDA" });
  try {
    if (avInflight) await avInflight.catch(() => {});                // another tab is refreshing: reuse its results
    avInflight = avRefresh(symbols).finally(() => { avInflight = null; }); await avInflight;
  }
  catch (e) { if (![...symbols].some(s => avCache.has(s))) return send(502, { error: "Alpha Vantage: " + e.message }); }
  send(200, { source: "Alpha Vantage", entitlement: avEntitlement, ttlSec: AV_TTL / 1000, updatedAt: avLastAt ? new Date(avLastAt).toISOString() : null,
              warning: avLastError || null, quotes: symbols.map(s => (avCache.get(s) || { quote: { symbol: s, price: null, missing: true } }).quote) });
}

// ---------------- Market regime (Alpha Vantage) ----------------
// Slow-moving inputs are cached for hours, so the regime costs a handful of AV calls per day.
const regimeCache = { at: 0, data: null }, REGIME_TTL = 15 * 60e3;
const sma = (a, n) => a.length >= n ? a.slice(-n).reduce((x, y) => x + y, 0) / n : null;
async function avDaily(symbol) {
  const { j, note } = await avCall({ function: "TIME_SERIES_DAILY_ADJUSTED", symbol, outputsize: "full" });
  const ts = j["Time Series (Daily)"]; if (!ts) throw new Error(note || "no daily data for " + symbol);
  return Object.entries(ts).map(([d, v]) => ({ d, c: Number(v["5. adjusted close"] ?? v["4. close"]) })).filter(x => Number.isFinite(x.c)).sort((a, b) => a.d < b.d ? -1 : 1).slice(-400);
}
function trendOf(rows) {
  const c = rows.map(r => r.c), last = c.at(-1), s50 = sma(c, 50), s200 = sma(c, 200);
  const rets = c.slice(1).map((v, i) => Math.log(v / c[i]));
  const vol20 = k => { const r = rets.slice(k - 20, k); const m = r.reduce((a, b) => a + b, 0) / r.length; return Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1) * 252) * 100; };
  const volNow = vol20(rets.length), hist = []; for (let k = Math.max(20, rets.length - 252); k <= rets.length; k++) hist.push(vol20(k));
  return { date: rows.at(-1).d, price: last, sma50: s50, sma200: s200, above50: last > s50, above200: last > s200, golden: s50 > s200,
           ret20: (last / c.at(-21) - 1) * 100, vol20: volNow, volPctile: Math.round(hist.filter(v => v <= volNow).length / hist.length * 100) };
}
async function buildRegime(breadth) {
  const [spy, qqq] = await Promise.all([avDaily("SPY"), avDaily("QQQ")]);
  const S = trendOf(spy), Q = trendOf(qqq);
  let rates = null, news = null;
  try { const { j } = await avCall({ function: "TREASURY_YIELD", interval: "daily", maturity: "10year" });
        const d = (j.data || []).filter(x => x.value !== ".").slice(0, 25); if (d.length > 20) rates = { date: d[0].date, y10: Number(d[0].value), chg20bp: Math.round((Number(d[0].value) - Number(d[20].value)) * 100) }; } catch {}
  try { const { j } = await avCall({ function: "NEWS_SENTIMENT", topics: "financial_markets", sort: "LATEST", limit: "50" });
        const f = (j.feed || []).map(x => Number(x.overall_sentiment_score)).filter(Number.isFinite); if (f.length) news = { score: f.reduce((a, b) => a + b, 0) / f.length, articles: f.length }; } catch {}
  const trend = [S.above200, S.above50, S.golden, Q.above200, Q.above50].filter(Boolean).length;          // 0..5
  const vol = S.volPctile >= 80 ? "stressed" : S.volPctile >= 50 ? "elevated" : "calm";
  let label = "Neutral";
  if (trend >= 4 && vol !== "stressed" && !(breadth && breadth.upPct < 35)) label = "Risk-on";
  if (trend <= 1 || (vol === "stressed" && trend <= 3) || (breadth && breadth.upPct < 25 && trend <= 2)) label = "Risk-off";
  const why = [`Trend ${trend}/5 (S&P ${S.above200 ? "above" : "below"} 200-day, Nasdaq-100 ${Q.above200 ? "above" : "below"} 200-day)`,
               `Volatility ${vol} (SPY 20-day ${S.vol20.toFixed(1)}%, ${S.volPctile}th percentile of the past year)`];
  if (breadth) why.push(`Breadth ${breadth.upPct.toFixed(0)}% of ${breadth.n} stock perps up today`);
  if (rates) why.push(`10-year yield ${rates.y10.toFixed(2)}% (${rates.chg20bp >= 0 ? "+" : ""}${rates.chg20bp} bp in 20 days)`);
  if (news) why.push(`News mood ${news.score >= 0.15 ? "bullish" : news.score <= -0.15 ? "bearish" : "neutral"} (${news.score.toFixed(2)} across ${news.articles} articles)`);
  return { label, trend, vol, spy: S, qqq: Q, rates, news, breadth, why, updatedAt: new Date().toISOString() };
}
async function avRegime(req, res, url) {
  const send = (code, body) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); };
  if (!AV_KEY) return send(503, { error: "Alpha Vantage key not set. Add ALPHAVANTAGE_API_KEY in Render → Environment." });
  const up = num(url.searchParams.get("up")), n = num(url.searchParams.get("n"));
  const breadth = up != null && n ? { upPct: up / n * 100, n } : null;
  try {
    if (!regimeCache.data || Date.now() - regimeCache.at > REGIME_TTL) { regimeCache.data = await buildRegime(null); regimeCache.at = Date.now(); }
    const d = regimeCache.data;                 // breadth is live (from the page); recompute label with it
    const out = breadth ? await (async () => { const r = { ...d, breadth }; let label = "Neutral";
      if (d.trend >= 4 && d.vol !== "stressed" && breadth.upPct >= 35) label = "Risk-on";
      if (d.trend <= 1 || (d.vol === "stressed" && d.trend <= 3) || (breadth.upPct < 25 && d.trend <= 2)) label = "Risk-off";
      r.label = label; r.why = [...d.why.filter(w => !w.startsWith("Breadth")), `Breadth ${breadth.upPct.toFixed(0)}% of ${n} stock perps up today`]; return r; })() : d;
    send(200, out);
  } catch (e) { send(502, { error: "Alpha Vantage: " + e.message }); }
}

// ---------------- Hyperliquid stock-perp contexts (no key) ----------------
// metaAndAssetCtxs gives each xyz perp's oracle price (the underlying stock while US markets are open), mark price,
// previous-day price and funding. Called directly from this server; cached 15 s and shared by every open page.
const HL_API = process.env.HL_API || "https://api.hyperliquid.xyz/info";
const hlCache = { at: 0, data: null }; let hlInflight = null;
async function hlAssets(req, res) {
  const send = (code, body) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)); };
  try {
    if (!hlCache.data || Date.now() - hlCache.at > 15000) {
      hlInflight = hlInflight || (async () => {
        const r = await fetch(HL_API, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "metaAndAssetCtxs", dex: "xyz" }), signal: AbortSignal.timeout(15000) });
        const [meta, ctxs] = await r.json();
        if (!meta || !Array.isArray(meta.universe) || !Array.isArray(ctxs)) throw new Error("unexpected Hyperliquid response");
        const rows = meta.universe.map((u, i) => ({ u, c: ctxs[i] || {} })).filter(x => !x.u.isDelisted).map(({ u, c }) => ({
          symbol: u.name, ticker: String(u.name).split(":").pop(), mark: num(c.markPx), oracle: num(c.oraclePx), mid: num(c.midPx), prevDay: num(c.prevDayPx),
          funding: num(c.funding), openInterest: num(c.openInterest), dayVolume: num(c.dayNtlVlm), maxLeverage: u.maxLeverage }));
        hlCache.data = { source: "Hyperliquid xyz", updatedAt: new Date().toISOString(), rows }; hlCache.at = Date.now();
      })().finally(() => { hlInflight = null; });
      await hlInflight;
    }
    send(200, hlCache.data);
  } catch (e) { if (hlCache.data) return send(200, { ...hlCache.data, warning: "stale: " + e.message }); send(502, { error: "Hyperliquid: " + e.message }); }
}

// startup self-check of the ChatGPT backend (UPSTREAM) that the terminal pages read: status + content type per endpoint
async function upstreamCheck() {
  const probes = [["GET", "/api/stocks"], ["GET", "/api/option-universe"], ["GET", "/api/news"], ["POST", "/api/hyperliquid", { type: "allMids" }]];
  for (const [m, p, b] of probes) {
    const t0 = Date.now();
    try { const r = await fetch(new URL(p, UPSTREAM), { method: m, headers: b ? { "Content-Type": "application/json" } : {}, body: b ? JSON.stringify(b) : undefined, signal: AbortSignal.timeout(30000) });
      const txt = await r.text(); console.log(`upstream ${p}: HTTP ${r.status} · ${r.headers.get("content-type") || "?"} · ${txt.length} bytes · ${Date.now() - t0} ms · ${txt.slice(0, 90).replace(/\s+/g, " ")}`); }
    catch (e) { console.log(`upstream ${p}: FAILED ${e.message}`); }
  }
}
http.createServer((req, res) => {
  const url = new URL(req.url, "http://x"), ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0];
  if (url.pathname === "/health") { res.writeHead(200, { "Cache-Control": "no-store" }); return res.end("ok"); }
  if (url.pathname === "/health.json") { const f = (keyless.sources().feeds || []); res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); return res.end(JSON.stringify({ ok: true, uptimeSec: Math.round(process.uptime()), at: new Date().toISOString(), host: process.env.NETLIFY ? "netlify-server" : "node", feeds: { up: f.filter(x => x.ok).length, down: f.filter(x => !x.ok).map(x => x.name) } })); }
  if (url.pathname === "/health/sources") return sourceHealth(req, res);
  if (url.pathname === "/logout") { res.writeHead(302, { ...sec, "Set-Cookie": "qs=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax", Location: "/" }); return res.end(); }
  if (url.pathname === "/login" && req.method === "POST") {
    let body = ""; req.on("data", c => { body += c; if (body.length > 4096) req.destroy(); });
    return req.on("end", () => {
      const f = fails.get(ip) || { n: 0, t: 0 };
      if (f.n >= 5 && Date.now() - f.t < 15 * 60e3) { res.writeHead(429, { ...sec, "Content-Type": "text/html" }); return res.end(login("Too many attempts. Try again in 15 minutes.")); }
      const form = new URLSearchParams(body), pw = form.get("password") || "", user = form.get("username") || "";
      if (!PASSWORD) { res.writeHead(500, { ...sec, "Content-Type": "text/html" }); return res.end(login("APP_PASSWORD is not set on the server.")); }
      const okUser = eq(user.trim().toLowerCase(), USERNAME.trim().toLowerCase()), okPw = eq(pw, PASSWORD);
      if (!okUser || !okPw) { fails.set(ip, { n: f.n + 1, t: Date.now() }); res.writeHead(401, { ...sec, "Content-Type": "text/html" }); return res.end(login("Wrong username or password.")); }
      fails.delete(ip);
      res.writeHead(302, { ...sec, "Set-Cookie": `qs=${encodeURIComponent(sign(String(Date.now() + DAYS * 864e5)))}; Path=/; Max-Age=${DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`, Location: "/" });
      res.end();
    });
  }
  if (!valid(cookie(req).qs)) {
    if (url.pathname.startsWith("/api/")) { res.writeHead(401, { ...sec, "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: "Sign in required" })); } res.writeHead(200, { ...sec, "Content-Type": "text/html; charset=utf-8" }); return res.end(login()); }
  if (url.pathname === "/api/t/gex" || url.pathname === "/api/t/map") return mapi.handle(req, res, url);
  if (url.pathname.startsWith("/api/t/")) return tapi.handle(req, res, url, async () => {
    const strat = await new Promise(resolve => { const chunks = []; const fake = { writeHead() {}, end(b) { try { resolve(JSON.parse(b || "{}")); } catch { resolve(null); } }, setHeader() {} }; strategies.handle(req, fake, new URL("/api/strategies/summary", "http://x")).then(d => { if (!d) resolve(null); }).catch(() => resolve(null)); });
    const z = (() => { try { return zone.snapshot(); } catch { return null; } })(), blocks = (() => { try { return portal.snapshot("blocks"); } catch { return null; } })();
    return { zone: z && { updatedAt: z.updatedAt, credit: z.credit, breadth: z.breadth && { state: z.breadth.state, tell: z.breadth.tell, spy: z.breadth.spy, aboveEma50: z.breadth.aboveEma50, spyAbove200: z.breadth.spyAbove200 }, gamma: z.gamma && { spy: z.gamma.spy, qqq: z.gamma.qqq, breadth: z.gamma.breadth, tide: z.gamma.tide }, dial: z.dial, swing: z.swing && { confirmed: z.swing.confirmed, inPullback: z.swing.inPullback }, econ: (z.econ || []).slice(0, 4) },
      blocks: blocks && { updatedAt: blocks.updatedAt, session: blocks.session, fear: blocks.fear, curve: blocks.curve, credit: blocks.credit, blocks: blocks.blocks, breadth: blocks.breadth },
      strategies: strat && (strat.strategies || []).map(x => ({ id: x.id, name: x.name, state: x.state, detail: x.stateDetail, status: x.status, level: x.level, lastRunAt: x.lastRunAt, lastError: x.lastError, paper: x.paper, backtest: x.backtest, rules: x.rules, order: x.order && { spy: x.order.spy, maxLoss: x.order.maxLoss, maxProfit: x.order.maxProfit, breakeven: x.order.breakeven, legs: x.order.legs, expiry: x.order.expiry } })) };
  });
  if (url.pathname.startsWith("/api/contango-shield") || url.pathname.startsWith("/api/box") || url.pathname.startsWith("/api/pullback-squeeze") || url.pathname === "/api/strategies/summary") {
    return strategies.handle(req, res, url).then(done => { if (!done) { res.writeHead(404); res.end(); } })
      .catch(e => { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: e.message })); });
  }
  if (url.pathname === "/box") { res.writeHead(302, { ...sec, Location: "/contango-shield" }); return res.end(); }
  if (url.pathname.startsWith("/api/oms/")) return oms.handle(req, res, url);
  if (url.pathname === "/api/zone") { res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); return res.end(JSON.stringify(zone.snapshot())); }
  if (url.pathname === "/api/flow") {
    return flow.snapshot(url.searchParams.get("view"), url.searchParams.get("symbol")).then(v => { res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(v)); })
      .catch(e => { res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify({ error: e.message })); });
  }
  if (url.pathname === "/api/tree") { res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); return res.end(JSON.stringify(tree.snapshot())); }
  if (url.pathname === "/api/terrain") {
    return terrain.snapshot(url.searchParams.get("symbol")).then(v => { res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(v)); })
      .catch(e => { res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify({ error: e.message })); });
  }
  if (url.pathname === "/api/zone/dte") {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify(dte.snapshot(url.searchParams.get("day"))));
  }
  if (url.pathname.startsWith("/api/live/")) {
    const page = decodeURIComponent(url.pathname.slice("/api/live/".length)).replace(/\/$/, "");
    return portal.refresh().then(() => { res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(portal.snapshot(page, url.searchParams))); }).catch(e => { res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify({ error: e.message, page })); });
  }
  if (url.pathname === "/api/zone/books") {
    if (url.searchParams.get("refresh") === "1") books.kick();
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    return res.end(JSON.stringify(books.snapshot()));
  }
  if (url.pathname === "/api/planner/chain") {
    return plannerChain.chain(url.searchParams.get("symbol"), url.searchParams.get("expiry"))
      .then(v => { res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(v)); })
      .catch(e => { res.writeHead(502, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: e.message })); });
  }
  if (url.pathname === "/api/payoff" && req.method === "POST") {         // same figures as the Structure Planner page, as JSON
    let body = ""; req.on("data", c => { body += c; if (body.length > 2e5) req.destroy(); });
    return req.on("end", () => { try { const out = plannerMath.summary(JSON.parse(body || "{}")); res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(out)); }
      catch (e) { res.writeHead(400, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: e.message })); } });
  }
  if (url.pathname === "/grids") { res.writeHead(302, { Location: "/grids/" }); return res.end(); }
  if (url.pathname.startsWith("/grids/")) return gridsProxy(req, res, url);
  if (url.pathname.startsWith("/api/p/")) return papi.handle(req, res, url);
  if (url.pathname === "/api/hl/assets") return hlAssets(req, res);
  if (url.pathname === "/api/av/quotes") return avQuotes(req, res, url);
  if (url.pathname === "/api/av/regime") return avRegime(req, res, url);
  if (url.pathname === "/api/news") return newsFeeds(req, res);
  if (url.pathname === "/api/paper-ledger") return paperLedger(req, res);
  if (url.pathname.startsWith("/api/")) return proxy(req, res, url);
  if (url.pathname === "/heatmap" || url.pathname === "/heatmap.html") { res.writeHead(302, { ...sec, Location: "/" }); return res.end(); }   // heat page removed
  if (url.pathname === "/levels") { res.writeHead(302, { ...sec, Location: "/zone#levels" }); return res.end(); }
  if (url.pathname === "/" ) url.pathname = "/dash.html";                  // new multi-panel terminal home
  else if (url.pathname === "/pages" || url.pathname === "/portal") url.pathname = "/portal.html";   // directory of every page
  else if (/^\/t\/[A-Za-z0-9.\^=\-]{1,12}$/.test(url.pathname)) url.pathname = "/ticker.html";
  else if (["/flow", "/riskmon", "/early", "/map", "/gex", "/gridbot"].includes(url.pathname)) url.pathname = url.pathname + ".html";
  else if (["/macro", "/macro-quants", "/macro-blocks", "/cohorts", "/cohort-strategies"].includes(url.pathname)) url.pathname = "/p" + url.pathname + ".html";   // terminal rebuilds; originals stay at /macro.html etc.
  let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[\/\\])+/, "");
  let file = path.join(SITE, p);
  if (!file.startsWith(SITE)) { res.writeHead(403); return res.end(); }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "index.html");
  if (!fs.existsSync(file) && fs.existsSync(file + ".html")) file += ".html";
  if (!fs.existsSync(file)) file = path.join(SITE, "index.html");           // single-page-app routes like /paper
  const ext = path.extname(file);
  if (ext === ".html") {
    let h = fs.readFileSync(file, "utf8");
    if (!h.includes("tm-skin.css")) h = h.replace("</head>", '<link rel="stylesheet" href="/tm-skin.css"><meta name="theme-color" content="#050505"></head>');
    if (!h.includes("tm-shell.js")) h = h.replace("</body>", '<script src="/tm-shell.js"></script></body>');
    res.writeHead(200, { ...sec, "Content-Type": TYPES[".html"] });
    return res.end(h);
  }
  res.writeHead(200, { ...sec, "Content-Type": TYPES[ext] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, "0.0.0.0", () => { setTimeout(upstreamCheck, 5000); console.log("QuantSignal on :" + PORT); if (process.env.PORTAL !== "off") portal.start(m => console.log(new Date().toISOString(), m)); if (process.env.ZONE !== "off") zone.start(m => console.log(new Date().toISOString(), m)); if (process.env.BOOKS !== "off") { dte.start(m => console.log(new Date().toISOString(), m)).catch(e => console.log("dte start failed: " + e.message)); books.start(m => console.log(new Date().toISOString(), m)); } oms.start().catch(e => console.log("oms start failed: " + e.message)); if (process.env.STRATEGIES !== "off") strategies.start(); tapi.start(m => console.log(new Date().toISOString(), m)); mapi.start(tapi.quotes);
  if (process.env.BOOKS !== "off") { terrain.start(m => console.log(new Date().toISOString(), m)).catch(e => console.log("terrain start failed: " + e.message)); require("./zone").setChainHook(c => terrain.observe(c)); flow.start(m => console.log(new Date().toISOString(), m)); tree.start(m => console.log(new Date().toISOString(), m)).catch(e => console.log("tree start failed: " + e.message)); }
  keepAwake(); });

// Keep-awake (owner request): on weekdays 04:00–20:30 ET the server requests its own public /health every
// 5 minutes so the free plan does not idle it during the sessions the engines need. Outside that window it
// may sleep, which keeps one service inside Render's 750 free instance-hours a month. A GitHub schedule
// wakes it each morning. KEEPALIVE=off disables this.
function keepAwake() {
  const base = process.env.RENDER_EXTERNAL_URL;
  if (!base || process.env.KEEPALIVE === "off") return;
  const { nyParts } = require("./oms/simbroker");
  setInterval(() => {
    const p = nyParts(Date.now());
    if (!p.trading || p.mins < 240 || p.mins > 1230) return;
    fetch(base.replace(/\/$/, "") + "/health", { signal: AbortSignal.timeout(10000) }).catch(() => {});
  }, 5 * 60e3).unref();
}
