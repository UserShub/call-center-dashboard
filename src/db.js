// SQLite storage. Events are applied with commutative, idempotent merges
// (min/max by occurred_at), so arrival order and duplicates cannot change state.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  event_id    TEXT PRIMARY KEY,
  run_id      TEXT NOT NULL,
  type        TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  payload     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_run ON events(run_id);
CREATE TABLE IF NOT EXISTS runs (
  run_id        TEXT PRIMARY KEY,
  first_seen    INTEGER NOT NULL,
  last_received INTEGER NOT NULL,
  max_occurred  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS calls (
  run_id      TEXT NOT NULL,
  call_id     TEXT NOT NULL,
  queued_at   INTEGER,
  ringing_at  INTEGER,
  answered_at INTEGER,
  ended_at    INTEGER,
  end_reason  TEXT,
  agent_id    TEXT,
  caller      TEXT,
  queue       TEXT,
  PRIMARY KEY (run_id, call_id)
);
CREATE TABLE IF NOT EXISTS agents (
  run_id       TEXT NOT NULL,
  agent_id     TEXT NOT NULL,
  name         TEXT,
  status       TEXT NOT NULL,
  status_at    INTEGER NOT NULL,
  status_event TEXT NOT NULL,
  PRIMARY KEY (run_id, agent_id)
);
`;

// "earliest wins" merge for a nullable timestamp column
const minOf = (c) => `COALESCE(MIN(${c}, excluded.${c}), ${c}, excluded.${c})`;
const wins = (time, tie) => `(excluded.${time} IS NOT NULL AND
  (${time} IS NULL OR excluded.${time} < ${time} OR (excluded.${time} = ${time} AND (${tie}))))`;
const queueWins = wins('queued_at', "(excluded.caller, excluded.queue) < (COALESCE(caller, ''), COALESCE(queue, '')) OR caller IS NULL");
const answerWins = wins('answered_at', 'excluded.agent_id < agent_id OR agent_id IS NULL');
const endWins = wins('ended_at', 'excluded.end_reason < end_reason OR end_reason IS NULL');
// a status event is newer if (occurred_at, event_id) is greater
const newer = `(excluded.status_at > status_at OR (excluded.status_at = status_at AND excluded.status_event > status_event))`;

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;');
  db.exec(SCHEMA);

  const st = {
    event: db.prepare('INSERT OR IGNORE INTO events VALUES (?,?,?,?,?,?)'),
    run: db.prepare(`INSERT INTO runs VALUES (?,?,?,?)
      ON CONFLICT(run_id) DO UPDATE SET last_received = excluded.last_received,
      max_occurred = MAX(max_occurred, excluded.max_occurred)`),
    call: db.prepare(`INSERT INTO calls (run_id, call_id, queued_at, ringing_at, answered_at, ended_at, end_reason, agent_id, caller, queue)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(run_id, call_id) DO UPDATE SET
        end_reason  = CASE WHEN ${endWins} THEN excluded.end_reason ELSE end_reason END,
        agent_id    = CASE WHEN ${answerWins} THEN excluded.agent_id ELSE agent_id END,
        queued_at   = ${minOf('queued_at')},
        ringing_at  = ${minOf('ringing_at')},
        answered_at = ${minOf('answered_at')},
        ended_at    = ${minOf('ended_at')},
        caller      = CASE WHEN ${queueWins} THEN excluded.caller ELSE caller END,
        queue       = CASE WHEN ${queueWins} THEN excluded.queue ELSE queue END`),
    agent: db.prepare(`INSERT INTO agents VALUES (?,?,?,?,?,?)
      ON CONFLICT(run_id, agent_id) DO UPDATE SET
        status       = CASE WHEN ${newer} THEN excluded.status ELSE status END,
        status_at    = CASE WHEN ${newer} THEN excluded.status_at ELSE status_at END,
        status_event = CASE WHEN ${newer} THEN excluded.status_event ELSE status_event END,
        name         = CASE WHEN ${newer} THEN COALESCE(excluded.name, name) ELSE COALESCE(name, excluded.name) END`),
  };

  // Returns 'stored' or 'duplicate'. Atomic: either everything is applied or nothing.
  function ingest(ev, rawBody) {
    const now = Date.now();
    db.exec('BEGIN IMMEDIATE');
    try {
      const { changes } = st.event.run(ev.event_id, ev.run_id, ev.type, ev.at, now, rawBody);
      if (changes === 0) { db.exec('ROLLBACK'); return 'duplicate'; }
      st.run.run(ev.run_id, now, now, ev.at);
      const d = ev.data;
      const c = [ev.run_id, ev.call_id];
      switch (ev.type) {
        case 'call.queued':
          st.call.run(...c, ev.at, null, null, null, null, null, d.from, d.queue); break;
        case 'call.ringing':
          st.call.run(...c, null, ev.at, null, null, null, null, null, null); break;
        case 'call.answered':
          st.call.run(...c, null, null, ev.at, null, null, ev.agent_id, null, null); break;
        case 'call.ended':
          st.call.run(...c, null, null, null, ev.at, d.reason, null, null, null); break;
        case 'agent.status_changed':
          st.agent.run(ev.run_id, ev.agent_id, d.name, d.status, ev.at, ev.event_id); break;
      }
      db.exec('COMMIT');
      return 'stored';
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }

  return { db, ingest, close: () => db.close() };
}
