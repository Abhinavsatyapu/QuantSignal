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
const GRIDS_URL = (process.env.GRIDS_URL || "").replace(/\/$/, ""), GRIDS_KEY = process.env.GRIDS_PORTAL_KEY || "";   // no default host: unset GRIDS_URL = offline console
const GRIDS_SHIM = `<script>/* live updates by polling (the portal does not proxy websockets) */(function(){class PollWS{constructor(){this.readyState=0;this.seen=null;this.first=true;setTimeout(()=>{this.readyState=1;this.onopen&&this.onopen({});this.tick()},30)}
async tick(){try{const s=await fetch('/grids/api/status?console=1',{cache:'no-store'});if(s.ok){const d=await s.json();this.onmessage&&this.onmessage({data:JSON.stringify({type:'state',data:d})})}
const l=await fetch('/grids/api/logs',{cache:'no-store'});if(l.ok){const a=await l.json(),fresh=[];for(const e of a){if(this.seen&&e.ts===this.seen.ts&&e.msg===this.seen.msg)break;fresh.push(e)}if(a[0])this.seen=a[0];if(this.first){fresh.splice(40);this.first=false}
fresh.reverse().forEach(e=>this.onmessage&&this.onmessage({data:JSON.stringify({type:'log',data:e})}))}}catch(e){}setTimeout(()=>this.tick(),document.hidden?10000:3000)}
send(){}close(){}addEventListener(t,f){this['on'+t]=f}}window.WebSocket=PollWS;
document.addEventListener('DOMContentLoaded',()=>{setTimeout(()=>{if(typeof refreshAccountPnl==='function')refreshAccountPnl();const src=document.getElementById('priceSource');if(typeof loadSymbols==='function'&&src)loadSymbols(src.value);},400);});})();</script>`;
// Offline console: the full Grid Bot console UI, wrapped in the terminal header/nav, in an "awaiting bot host" state.
const GRIDS_OFFLINE_STATE = { offline: true, running: false, lastPrice: null, entryPrice: null, upperLimit: null, lowerLimit: null, openOrders: [], fillHistory: [], completedRoundTrips: [], pendingRoundTrips: [],
  stats: null, logsRecent: [], hedge: { enabled: false, spotInventory: null, currentShortQty: null, targetShortQty: null, lastCheckTs: null, lastRebalanceTs: null, symbol: null, log: [] } };
function gridsOfflineReason() { return !GRIDS_KEY ? "The portal key for the bot host is not configured on this site." : !process.env.GRIDS_URL ? "The bot host address (GRIDS_URL) is not set yet." : "The bot host did not answer."; }
function gridsOfflinePage() {
  let html = fs.readFileSync(path.join(SITE, "grids-console.html"), "utf8");
  html = html.replace(/(["'`])\/api\//g, "$1/grids/api/").replace("<head>", "<head>" + GRIDS_SHIM);
  const banner = `<style>
body{padding-top:0!important}#qs-grids-offline{margin:10px 14px 4px;border:1px solid #5a4310;background:#141005;color:#e8d9b0;padding:12px 16px;font:13px/1.5 "IBM Plex Sans",system-ui,sans-serif;border-radius:4px}
#qs-grids-offline b{color:#ffb000;letter-spacing:.08em;font:600 12px "IBM Plex Mono",monospace}#qs-grids-offline ul{margin:6px 0 0 18px;padding:0}#qs-grids-offline li{margin:2px 0}
#qs-grids-offline code{font:12px "IBM Plex Mono",monospace;color:#ffd479}#qs-grids-offline .ok{color:#1fc97f}#qs-grids-offline .no{color:#ffb648}
</style><div id="qs-grids-offline" role="status"><b>GRID BOT · OFFLINE — AWAITING BOT HOST + BINANCE KEYS</b>
<div>This is the full Grid Bot console. It is shown in a read-only standby state because the bot host is not connected: ${gridsOfflineReason()} Nothing here can start, stop or place orders while offline.</div>
<ul><li>Portal link key: ${GRIDS_KEY ? '<span class="ok">configured</span>' : '<span class="no">not configured</span>'}</li>
<li>Bot host address (GRIDS_URL): ${process.env.GRIDS_URL ? '<span class="ok">configured</span>' : '<span class="no">not set — add it on the site once the bot host is running</span>'}</li>
<li>Binance API keys: stored only on the bot host, never on this site.</li></ul>
<div style="margin-top:6px">Once the bot host is running with the same portal key and its Binance keys, and GRIDS_URL points to it, this page connects automatically with no code changes. The market panels on <a href="/gridbot" style="color:#ffb648">/gridbot</a> already use Binance public market data.</div></div>`;
  html = html.replace(/<body([^>]*)>/, '<body$1 class="tm-native">' + banner);
  if (!html.includes("tm-skin.css")) html = html.replace("</head>", '<link rel="stylesheet" href="/tm-skin.css"><meta name="theme-color" content="#050505"></head>');
  if (!html.includes("tm-shell.js")) html = html.replace("</body>", '<script src="/tm-shell.js"></script><script>(function(){const f=()=>{["startBtn","stopBtn","acctRefreshBtn"].forEach(id=>{const b=document.getElementById(id);if(b){b.disabled=true;b.title="Offline: bot host not connected";b.style.pointerEvents="none";b.style.opacity=".45";b.style.cursor="not-allowed"}});const st=document.getElementById("statusText");if(st)st.textContent="Offline · awaiting bot host";const lf=document.getElementById("logFeed");if(lf&&!lf.children.length)lf.innerHTML=\'<div style="opacity:.7;padding:8px">No log — bot host not connected.</div>\';};if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",f);else f();})();</script></body>');
  return html;
}
function gridsOfflineApi(req, res, sub, url) {
  const json = (code, o) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(o)); };
  if (req.method !== "GET") return json(503, { ok: false, offline: true, error: "Grid bot offline — awaiting bot host + Binance keys. Nothing was sent." });
  if (sub === "/api/status" && !url.searchParams.has("console")) return json(503, { offline: true, error: "Grid bot offline — awaiting bot host + Binance keys" });   // /gridbot console
  if (sub === "/api/status") return json(200, GRIDS_OFFLINE_STATE);
  if (sub === "/api/logs") return json(200, []);
  if (sub === "/api/account") return json(200, { offline: true, error: "offline" });
  return json(200, { offline: true });
}
async function gridsProxy(req, res, url) {
  const sub = url.pathname.slice("/grids".length) || "/";
  const isPage = sub === "/" || sub === "/index.html";
  if (!(isPage || sub.startsWith("/api/"))) { res.writeHead(302, { Location: "/grids/" }); return res.end(); }
  const offline = () => { if (isPage) { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }); return res.end(gridsOfflinePage()); } return gridsOfflineApi(req, res, sub, url); };
  if (!GRIDS_KEY || !process.env.GRIDS_URL) return offline();
  let body; if (req.method === "POST") { const chunks = []; for await (const c of req) { chunks.push(c); if (chunks.reduce((n, x) => n + x.length, 0) > 65536) { res.writeHead(413); return res.end(); } } body = Buffer.concat(chunks); }
  try {
    const r = await fetch(GRIDS_URL + sub + url.search, { method: req.method, body, redirect: "manual", signal: AbortSignal.timeout(20000),
      headers: { "x-portal-key": GRIDS_KEY, "content-type": req.headers["content-type"] || "application/json", ...(req.headers["x-gb"] ? { "x-gb": req.headers["x-gb"] } : {}) } });
    const type = r.headers.get("content-type") || "application/octet-stream", head = { "Content-Type": type, "Cache-Control": "no-store", "X-Frame-Options": "SAMEORIGIN" };
    if (r.status >= 500 || (isPage && !type.includes("text/html")) || r.status === 401 || r.status === 403 || r.status === 404) return offline();
    if (type.includes("text/html")) {
      let html = await r.text();
      html = html.replace(/(["'`])\/api\//g, "$1/grids/api/").replace("<head>", "<head>" + GRIDS_SHIM);
      res.writeHead(r.status, head); return res.end(html);
    }
    res.writeHead(r.status, head); res.end(Buffer.from(await r.arrayBuffer()));
  } catch (e) { return offline(); }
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
    if (!newsCache || Date.now() - newsCache.at > 60e3) newsCache = { at: Date.now(), body: await newsMod.load() };
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(newsCache.body));
  } catch (e) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ fetchedAt: new Date().toISOString(), feeds: [], error: e.message }));
  }
}
// Trading Terminal / Signals / Paper / Risk / Webhook lab removed (and their /api/paper-ledger, /api/hl/assets, /api/av/* endpoints).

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
    return portal.refreshWithin(6000).then(() => { res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(portal.snapshot(page, url.searchParams))); }).catch(e => { res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify({ error: e.message, page })); });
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
  if (url.pathname === "/api/news") return newsFeeds(req, res);
  if (url.pathname.startsWith("/api/")) return proxy(req, res, url);
  if (["/terminal", "/signals", "/paper", "/risk", "/webhook", "/index.html", "/options", "/gamma"].includes(url.pathname)) { res.writeHead(302, { ...sec, Location: "/pages" }); return res.end(); }   // removed legacy terminal views
  if (url.pathname === "/heatmap" || url.pathname === "/heatmap.html") { res.writeHead(302, { ...sec, Location: "/" }); return res.end(); }   // heat page removed
  if (url.pathname === "/levels") { res.writeHead(302, { ...sec, Location: "/zone#levels" }); return res.end(); }
  if (url.pathname === "/" ) url.pathname = "/dash.html";                  // new multi-panel terminal home
  else if (url.pathname === "/pages" || url.pathname === "/portal") url.pathname = "/portal.html";   // directory of every page
  else if (/^\/t\/[A-Za-z0-9.\^=\-]{1,12}$/.test(url.pathname)) url.pathname = "/ticker.html";
  else if (["/flow", "/news", "/riskmon", "/early", "/map", "/gex", "/gridbot"].includes(url.pathname)) url.pathname = url.pathname + ".html";
  else if (["/macro", "/macro-quants", "/macro-blocks", "/cohorts", "/cohort-strategies"].includes(url.pathname)) url.pathname = "/p" + url.pathname + ".html";   // terminal rebuilds; originals stay at /macro.html etc.
  let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[\/\\])+/, "");
  let file = path.join(SITE, p);
  if (!file.startsWith(SITE)) { res.writeHead(403); return res.end(); }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, "portal.html");
  if (!fs.existsSync(file) && fs.existsSync(file + ".html")) file += ".html";
  if (!fs.existsSync(file)) { res.writeHead(302, { ...sec, Location: "/pages" }); return res.end(); }   // unknown page → portal (the legacy single-page terminal is gone)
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
