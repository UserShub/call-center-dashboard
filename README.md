# Live call-center dashboard

Webhook ingest service + live supervisor dashboard + stats API. Zero npm dependencies:
Node's built-in HTTP server and `node:sqlite`.

## Prerequisites
- Node **22.13 or newer** (24 also works). Nothing else: no database server, no accounts.

## Run locally

Run these commands from the repository root in a fresh checkout.

```bash
cp .env.example .env
npm start
```

| What | URL |
|---|---|
| Dashboard | http://localhost:3000/ |
| Webhook (POST) | http://localhost:3000/webhooks/calls |
| Stats | http://localhost:3000/api/stats?run_id=\<run_id\> |
| Health | http://localhost:3000/healthz |

Keep the server running and open the dashboard. In a second terminal, run both simulator packs with the port and secret from `.env`.

```bash
npm run sim
```

Use a slower rate to watch a single run update in the browser.

```bash
npm run sim -- --check open_calls --rate 3
```

## Environment variables (`.env.example`)
| Variable | Meaning |
|---|---|
| `WEBHOOK_SECRET` | **Shared HMAC secret** for `X-Signature` (required; server refuses to start without it) |
| `PORT` | HTTP port, default 3000 |
| `DB_PATH` | SQLite file, default `./data/calls.db` |
| `SLA_ALERT_THRESHOLD` | Dashboard alert when service level % is below this, default 80 |

## Tests
```bash
npm test
```
Starts the app on loopback and runs the supplied simulator (both packs across five seeds). Additional tests
cover request validation, signatures, duplicate delivery, event ordering, missing queue events and dashboard streams.

## Deploy (free tier, Render)
1. Push the repo to GitHub. In Render: **New → Blueprint**, pick the repo (`render.yaml`, Docker, free plan).
2. Set `WEBHOOK_SECRET` when prompted. Use a new secret for production and retain it for simulator runs.
3. Check `/healthz` on the service URL, then run `node simulator/sim.mjs --url "$PUBLIC_WEBHOOK_URL" --secret "$WEBHOOK_SECRET" --pack all` with the production webhook URL and secret set in your shell.

Free instances sleep when idle and have an ephemeral disk, so history is lost on restart. That is fine for
simulator runs; see `DESIGN.md` for the production answer (managed Postgres). The simulator retries the first
request while the host wakes up.

## Extensions included
Reconnect recovery (full snapshot pushed on every connect), run selector, SLA alert banner, tests + CI.

## Time spent
Codex spent about 15 minutes on the follow-up contract review, fixes, and initial local verification. Add the original implementation time before reporting the total.
