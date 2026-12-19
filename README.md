# Live call-center dashboard

Webhook ingest service + live supervisor dashboard + stats API. Zero npm dependencies:
Node's built-in HTTP server and `node:sqlite`.

## Prerequisites
- Node **22.13 or newer** (24 also works). Nothing else: no database server, no accounts.

## Run locally (3 commands from clone)
```bash
git clone <this-repo> && cd <this-repo>
cp .env.example .env
npm start
```

| What | URL |
|---|---|
| Dashboard | http://localhost:3000/ |
| Webhook (POST) | http://localhost:3000/webhooks/calls |
| Stats | http://localhost:3000/api/stats?run_id=\<run_id\> |
| Health | http://localhost:3000/healthz |

Run the simulator against it (second terminal; the dashboard follows the newest run automatically):
```bash
node simulator/sim.mjs --url http://localhost:3000/webhooks/calls --secret dev-secret --pack all --rate 3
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
Starts the app in-process and runs the **real simulator** (all packs, 5 seeds) plus unit-level checks for
signatures, validation, unknown types, empty runs, missing `call.queued`, ordering and duplicates.

## Deploy (free tier, Render)
1. Push the repo to GitHub. In Render: **New → Blueprint**, pick the repo (`render.yaml`, Docker, free plan).
2. Set `WEBHOOK_SECRET` when prompted. Webhook URL is `https://<service>.onrender.com/webhooks/calls`.
3. Check `https://<service>.onrender.com/healthz`, then run the simulator against the public URL.

Free instances sleep when idle and have an ephemeral disk, so history is lost on restart. That is fine for
simulator runs; see `DESIGN.md` for the production answer (managed Postgres). The simulator retries the first
request while the host wakes up.

## Extensions included
Reconnect recovery (full snapshot pushed on every connect), run selector, SLA alert banner, tests + CI.

## Time spent
TODO: fill in your honest number (the assignment asks for it; say so if you went over 2 hours).
