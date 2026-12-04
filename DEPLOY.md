# Deploying to Render (always-on web service)

Current blueprint: **Starter** web service in `singapore`, Docker runtime, auto-deploy from `main` after CI, plus a
Starter worker and a 5-minute cron for the Contango Shield paper strategy. Starter is billed. Syncing this blueprint changes a
previously Free service onto Starter and attaches a 1 GB disk at `/var/data`.

* Free instances spin down after about 15 minutes without inbound traffic. Contango Shield does not use an in-process timer in
  that process. The worker pings `/health` every 5 minutes anyway, which also keeps a Free instance from sleeping,
  but a cold start looks like a failed health check and can cause a restart loop. Use Starter for the web service.
* `.github/workflows/keepalive.yml` still pings `/health` as a backup. GitHub cron is often late.
* The disk holds SQLite for the rest of the app. Contango Shield paper trades, heartbeats, and settings are written to
  **Postgres** (`DATABASE_URL`) so the web service and the worker share them. The cron service cannot mount a disk.
* Run exactly **one** web instance: SQLite plus a single execution engine. Never run the local pm2 copy at the same time.

## Contango Shield (weekly SPY put spread, paper only)

The page is `/contango-shield` (`/box` redirects there). It does not place orders. Friday evaluation (15:25–16:00 America/New_York) and expiry
settlement run inside `server/box-worker.js` every 5 minutes, and again from the cron `quantsignal-contango-shield-heartbeat`
(`*/5 * * * *`) when the worker lock is stale. Both jobs are idempotent: a week is logged once, and an expired
open spread is settled once. If the process was down at 15:30 ET and comes back before 16:00 ET, that check-in
still opens the paper spread. After the close it logs the week as missed and does not open. Every check-in settles
any open paper position whose expiry Friday is already at or past 16:00 ET. Rows live in `contango_shield_weeks`, `contango_shield_heartbeats`, `contango_shield_settings`, and `contango_shield_meta`.

`/health` stays the process liveness check and adds a `contangoShield` object (level, last heartbeat, last error).
The Contango Shield page shows that heartbeat in green (under 8 minutes and healthy), amber (late, a failed web ping, or a stale gap),
or red (no row, database down, or older than 15 minutes).

After three failed web `/health` pings (about 15 minutes) the heartbeat asks Render to restart the web service,
then waits 30 minutes before trying again. Set **one** of:

| Variable | Where | Purpose |
|---|---|---|
| `DATABASE_URL` | web, worker, cron | Same Postgres string. Required. Without it the worker and cron exit and the page says the book is local-only. |
| `BOX_HEALTH_URL` | worker, cron | Web `/health` to ping. Blueprint default is `https://quantsignal-xnrq.onrender.com/health` because that host returns this app's JSON health. `https://quantsignal-portal.onrender.com/health` currently returns plain `ok` from a different sign-in page — point this at the service that actually runs this repo. |
| `RENDER_DEPLOY_HOOK_URL` | worker, cron | Deploy hook for the **web** service. Used first. |
| `RENDER_API_KEY` | worker, cron | Render API key. Used only if the hook is unset. |
| `RENDER_SERVICE_ID` | worker, cron | Web service id (`srv-…`) for `POST /v1/services/{id}/restart`. |
| `BOX_HEALTH_FAILS` | worker, cron | Consecutive failed pings before a restart. Default `3`. |
| `BOX_RESTART_COOLDOWN_MS` | worker, cron | Minimum time between restarts. Default 30 minutes. |
| `BOX_ALERT_WEBHOOK_URL` | worker, cron | Optional. POST `{"text":"…"}` on a failure/recovery transition (Slack incoming webhooks). |
| `BOX_TELEGRAM_BOT_TOKEN`, `BOX_TELEGRAM_CHAT_ID` | worker, cron | Optional Telegram alert, same transitions. |
| `PG_DRIVER` | any | Set to `neon-serverless` if the host blocks Postgres port 5432. |
| `BOX_HEARTBEAT_MS` | worker | Loop interval. Default 300000. |

Create the worker and cron by syncing the blueprint (Render → Blueprint → Manual sync), then paste `DATABASE_URL`
and the restart secret onto **both** new services. Suspend either the worker or the cron in the dashboard if you
only want one of them; keep at least the worker so a sleeping cron cannot miss Friday. Option quotes use Alpaca
when `ALPACA_KEY_ID` / `ALPACA_SECRET_KEY` are set, otherwise the public Cboe delayed chain, then Yahoo, then the
flat-VIX model.

## Option A: Blueprint (recommended)
1. Push this repo to GitHub. `.env`, `data/`, `logs/`, `node_modules/` and `original/` are git-ignored.
2. In Render, go to **New → Blueprint**, pick the repo, and Render reads `render.yaml`. That creates:
   * a Docker web service `quantsignal` on plan `starter`, health check `/health`, disk at `/var/data`
   * a worker `quantsignal-contango-shield-worker` and a cron `quantsignal-contango-shield-heartbeat` (`*/5 * * * *`)
   * env vars; `WEBHOOK_SECRET` and `ADMIN_TOKEN` are auto-generated. `DATABASE_URL` is entered by you and must be copied onto the worker and the cron.
3. Fill in the `sync: false` secrets in the dashboard: `HL_TESTNET_PRIVATE_KEY` and `HL_ACCOUNT_ADDRESS`.
4. Deploy. Then open `https://<service>.onrender.com/health`, then `/autotrader`, and unlock with `ADMIN_TOKEN`
   (Render dashboard → Environment).
5. TradingView alert URL: `https://<service>.onrender.com/webhook`. Put `WEBHOOK_SECRET` in the JSON body as `"secret"`.

## Option B: manual web service
New → Web Service → Docker. Health check path `/health`. Add a Disk with mount path `/var/data`, and set the env vars below.
Render injects `PORT`, and the server binds to it on `0.0.0.0`.

## Environment variables
| Variable | Required | Notes |
|---|---|---|
| `DATA_DIR` | yes | `/tmp/data` on Free (ephemeral) or `/var/data` with a paid disk. Holds `quantsignal.db` and the live `config.json` |
| `WEBHOOK_SECRET` | yes | Shared secret for `POST /webhook` |
| `ADMIN_TOKEN` | yes | Bearer token for the Auto-Trader console / `/api/autotrader/*` |
| `HL_TESTNET_PRIVATE_KEY` | for live testnet | Hyperliquid **testnet** API-wallet key. Missing → DRY-RUN |
| `HL_ACCOUNT_ADDRESS` | for live testnet | Main account the API wallet trades for. Missing → DRY-RUN |
| `NETWORK` | no | `testnet` (default). This **always overrides** config. Mainnet also needs the next two |
| `HL_MAINNET_CONFIRM` / `HL_MAINNET_PRIVATE_KEY` | no | Only if you deliberately go mainnet (`yes` + key) |
| `PORT`, `HOST` | no | Render sets `PORT`; `HOST` defaults to `0.0.0.0` |
| `ALPACA_KEY_ID` / `ALPACA_SECRET_KEY` | for options data | Alpaca market-data keys (secret, server-side only) for the derivatives pages |
| `ALPACA_OPTIONS_FEED` | no | `indicative` (default) or `opra` (subscription) |
| `ALPACA_STOCK_FEED` | no | `iex` (default), `sip`, `delayed_sip` |
| `OPTIONS_FALLBACK` | no | `cboe` = Cboe delayed chain when no Alpaca keys (off by default) |
| `STOCK_DEX` | no | HIP-3 dex to trade (default `xyz`) |
| `SCANNER_ASSETS`, `SCANNER_INTERVAL`, `SCANNER_ENABLED` | no | e.g. `NVDA,TSLA,AAPL`, `1h` |
| `RISK_PER_TRADE_PCT`, `MAX_LEVERAGE`, `MAX_CONCURRENT_POSITIONS`, `MAX_POSITION_USD`, `DAILY_LOSS_LIMIT_PCT`, `TAKE_PROFIT_R`, `SLIPPAGE_PCT`, `DRY_RUN_EQUITY` | no | Seed values |

**Seed semantics:** on first boot (no `config.json` on the disk yet), the repo's `config.json` plus these env vars are
written to `$DATA_DIR/config.json`. After that, the UI edits that file and the edits survive redeploys. To re-seed, delete
the file on the disk. `NETWORK` is the exception and is read from the environment on every boot.

## Notes
* Never set `numInstances` > 1, or two engines would both trade.
* To roll back to signal-only mode, unset `HL_TESTNET_PRIVATE_KEY`; the engine runs DRY-RUN.
* Local Docker test:
  `docker build -t quantsignal . && docker run -p 8787:8787 -v $PWD/data:/var/data --env-file .env quantsignal`
