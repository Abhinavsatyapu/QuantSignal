# Deploying QuantSignal Terminal on Netlify (Server, early access)

- Entry: `netlify/server/index.mjs` runs `server.js` unchanged (DATA_DIR=/tmp/data; the FS is read-only except /tmp).
- Env vars: `OWNER_PASSWORD`, `SESSION_SECRET`, `DATABASE_URL` (Neon Postgres), optional `UW_API_KEY`, `GRIDS_PORTAL_KEY`, `ALPACA_*`.
- Health: `/health` (plain `ok`, no-store) and `/health.json` (uptime + per-feed status).
- Deploy: `npx -y @netlify/mcp@latest --site-id <id> --proxy-path "<path from deploy-site>"` or link the repo in Netlify.
- Netlify Server scales to zero after ~5 min without traffic; the first request then pays a cold start (must stay < 20 s). A 1-minute external ping keeps it warm.
- Terminal API: `/api/t/{dash,tape,quotes,search,chart,flow,heat,early,feeds}` (see `terminal-api.js`).
