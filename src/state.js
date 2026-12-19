// Pure read-side logic: turns stored calls/agents into stats and dashboard snapshots.
export const SLA_MS = 20_000;
const round1 = (x) => Math.round(x * 10) / 10;

// A call that ended as "completed" must have been answered, even if its
// call.answered event never arrived. Wait time is then unknown.
const isAnswered = (c) => c.answered_at !== null || c.end_reason === 'completed';
const waitMs = (c) =>
  c.answered_at !== null && c.queued_at !== null ? Math.max(0, c.answered_at - c.queued_at) : null;

export function outcome(c) {
  if (isAnswered(c)) return c.ended_at !== null ? 'completed' : 'in_progress';
  if (c.ended_at !== null) return 'abandoned';
  return 'waiting';
}

export function computeStats(calls, agents) {
  let answered = 0, abandoned = 0, inProgress = 0, waiting = 0, slaOk = 0, waitSum = 0, waitN = 0;
  for (const c of calls) {
    const o = outcome(c);
    if (isAnswered(c)) {
      answered++;
      const w = waitMs(c);
      if (w !== null) { waitSum += w; waitN++; if (w <= SLA_MS) slaOk++; }
    }
    if (o === 'abandoned' && c.end_reason === 'abandoned') abandoned++;
    if (o === 'in_progress') inProgress++;
    if (o === 'waiting') waiting++;
  }
  const offered = answered + abandoned;
  const byStatus = { available: 0, on_call: 0, break: 0, offline: 0 };
  for (const a of agents) if (a.status in byStatus) byStatus[a.status]++;
  return {
    total_calls: calls.length,
    answered,
    abandoned,
    in_progress: inProgress,
    waiting,
    avg_wait_seconds: waitN ? round1(waitSum / waitN / 1000) : 0,
    sla_percent: offered ? round1((100 * slaOk) / offered) : 0,
    agents: byStatus,
  };
}

export function createReader(db) {
  const q = {
    calls: db.prepare('SELECT * FROM calls WHERE run_id = ?'),
    agents: db.prepare('SELECT * FROM agents WHERE run_id = ? ORDER BY agent_id'),
    run: db.prepare('SELECT * FROM runs WHERE run_id = ?'),
    runs: db.prepare('SELECT run_id, last_received FROM runs ORDER BY last_received DESC, rowid DESC LIMIT 50'),
    latest: db.prepare('SELECT run_id FROM runs ORDER BY last_received DESC, rowid DESC LIMIT 1'),
  };
  const load = (runId) => ({ calls: q.calls.all(runId), agents: q.agents.all(runId) });

  return {
    latestRunId: () => q.latest.get()?.run_id ?? null,
    listRuns: () => q.runs.all(),
    stats(runId) {
      const { calls, agents } = load(runId);
      return computeStats(calls, agents);
    },
    // Everything the dashboard needs, in one message. Full state each time means a
    // reconnecting browser recovers just by receiving the next snapshot.
    snapshot(runId, slaThreshold) {
      const { calls, agents } = load(runId);
      const run = q.run.get(runId);
      const now = run?.max_occurred ?? null; // simulated clock = latest occurred_at seen
      const stats = computeStats(calls, agents);
      const onCall = new Map();
      for (const c of calls) if (outcome(c) === 'in_progress' && c.agent_id) onCall.set(c.agent_id, c.call_id);
      const waiting = calls
        .filter((c) => outcome(c) === 'waiting')
        .sort((a, b) => (a.queued_at ?? Infinity) - (b.queued_at ?? Infinity))
        .map((c) => ({
          call_id: c.call_id, caller: c.caller, queue: c.queue,
          waited_seconds: c.queued_at !== null && now !== null ? round1(Math.max(0, now - c.queued_at) / 1000) : null,
        }));
      const recent = calls
        .filter((c) => c.ended_at !== null)
        .sort((a, b) => b.ended_at - a.ended_at)
        .slice(0, 15)
        .map((c) => ({
          call_id: c.call_id, caller: c.caller, outcome: outcome(c), agent_id: c.agent_id,
          wait_seconds: waitMs(c) === null ? null : round1(waitMs(c) / 1000),
          ended_at: new Date(c.ended_at).toISOString(),
        }));
      const offered = stats.answered + stats.abandoned;
      return {
        run_id: runId,
        now: now === null ? null : new Date(now).toISOString(),
        stats,
        waiting,
        recent,
        agents: agents.map((a) => ({
          agent_id: a.agent_id, name: a.name, status: a.status, call_id: onCall.get(a.agent_id) ?? null,
        })),
        sla_alert: offered > 0 && stats.sla_percent < slaThreshold,
        sla_threshold: slaThreshold,
      };
    },
  };
}
