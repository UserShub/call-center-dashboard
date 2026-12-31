# Design

## High-level
```
 vendor/simulator ──POST (HMAC-signed)──▶ /webhooks/calls ──▶ verify ▶ validate ▶ SQLite (one txn)
                                                                                    │
 browser ◀──SSE full snapshot (≤10/s, immediately on connect)── hub ◀── notify run ─┘
 browser / checker ──GET /api/stats?run_id= ──▶ same read model
```
One Node process. The webhook handler does a single synchronous SQLite transaction and returns, so it
answers in milliseconds (vendor timeout is 3s). SSE clients get a debounced snapshot after each write.

## Low-level
**Tables:** `events` (raw log, `event_id` primary key), `runs`, `calls` (one row per call with `queued_at`,
`ringing_at`, `answered_at`, `ended_at`, `end_reason`, `agent_id`), `agents` (current status per agent).

**Duplicates:** `INSERT OR IGNORE` on `event_id`; if nothing was inserted the transaction rolls back and we
return 200. Retries are therefore safe.

**Ordering:** call merges use the earliest occurrence time for each event type. Queue metadata comes from
the winning queue event, and the assigned agent and ending reason come from the winning answer and end
events. If two call events have the same timestamp, their associated values break ties lexicographically.
Agent status uses the greatest `(occurred_at, event_id)`. A ringing event delivered after an end only fills
the ringing timestamp. The run selector orders runs by the last accepted delivery time.

**Call state is derived, not stored:** answered = has `answered_at` (or ended `completed`);
abandoned = ended `abandoned` and never answered; in progress = answered, not ended; waiting = neither.
A call missing `call.queued` still counts; it has no wait time, is excluded from the average, and is
outside SLA. Times are integer milliseconds so 20.000s is inside SLA and 20.001s is outside, exactly.

**Clock:** "now" for waiting calls is the latest `occurred_at` seen in the run (simulated clock).

**Request handling:** Validate the signature format and compare the HMAC over the raw bytes before JSON
parsing. Unauthorized requests get 401, malformed requests get 400, oversized bodies get 413, and unknown
event types get 202. None are stored. Storage failures return 500 so the vendor can retry. The dashboard
inserts vendor-supplied text as text nodes.

## Trade-offs
1. **Merge-on-write vs. event sourcing/replay.** Write-time idempotent merges keep reads trivial and writes
   O(1); the raw `events` table still allows a rebuild if rules change.
2. **SSE with full snapshots vs. WebSocket/deltas.** Snapshots make reconnect recovery free (no cursors,
   no replay) at the cost of bandwidth, which is irrelevant at dashboard scale.
3. **SQLite, single process, zero dependencies** vs. Postgres. Simple, runs locally with no accounts,
   fits free tiers; the cost is no horizontal scaling and ephemeral disk on free hosts.

## Cut / known issues / two more days
- Cut: auth on the dashboard and stats endpoints, history charts, the AI feature.
- Known: stats recompute from a run's call rows per request (fine for small runs); free-host disk is ephemeral.
- Reasoned guesses: `call.ended` with `completed` but no `answered` event counts as answered; an unknown
  `data.reason` / `data.status` value is rejected with 400.
- Two more days: Postgres, incremental per-run counters, per-tenant secrets, metrics + error tracking.

## 10,000 accounts at 5,000 events/s (SDE 4 sketch)
Ingest becomes a thin, stateless tier: verify the tenant's HMAC, append to a partitioned log (Kafka/Redpanda,
key = `account_id:run_id`), return 202. Workers apply the same commutative merges to Postgres (partitioned by
account) with `INSERT ... ON CONFLICT` for dedupe, and maintain per-run counters incrementally. A fan-out
tier (Redis pub/sub or NATS) feeds SSE gateways; batch and coalesce pushes. Back-pressure via queue depth,
per-tenant rate limits, and a dead-letter queue for poison events.
