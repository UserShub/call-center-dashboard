// Validation of webhook bodies. Returns { ok: true, event } or { ok: false, error }.
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const STATUSES = new Set(['available', 'on_call', 'break', 'offline']);
const REASONS = new Set(['completed', 'abandoned']);
export const KNOWN_TYPES = new Set([
  'call.queued', 'call.ringing', 'call.answered', 'call.ended', 'agent.status_changed',
]);

const str = (v) => typeof v === 'string' && v.length > 0 && v.length <= 256;
const text = (v) => typeof v === 'string' && v.trim().length > 0;

export function validate(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return bad('body must be an object');
  const { event_id, run_id, type, occurred_at, call_id, agent_id } = body;
  const data = body.data === undefined ? {} : body.data;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return bad('data must be an object');
  if (!str(event_id)) return bad('event_id required');
  if (!str(run_id)) return bad('run_id required');
  if (!str(type)) return bad('type required');
  if (typeof occurred_at !== 'string' || !ISO.test(occurred_at)) return bad('occurred_at invalid');
  const at = Date.parse(occurred_at);
  if (Number.isNaN(at)) return bad('occurred_at invalid');
  const date = occurred_at.slice(0, 10);
  if (new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date) return bad('occurred_at invalid');

  const ev = { event_id, run_id, type, at, call_id: null, agent_id: null, data };
  if (!KNOWN_TYPES.has(type)) return { ok: true, event: ev, known: false };

  if (type.startsWith('call.')) {
    if (!str(call_id)) return bad('call_id required');
    ev.call_id = call_id;
  }
  if (type === 'call.ringing' || type === 'call.answered' || type === 'agent.status_changed') {
    if (!str(agent_id)) return bad('agent_id required');
  }
  if (str(agent_id)) ev.agent_id = agent_id;
  if (type === 'call.queued' && (!text(data.from) || !text(data.queue))) return bad('data.from and data.queue required');
  if (type === 'call.ended' && !REASONS.has(data.reason)) return bad('data.reason invalid');
  if (type === 'agent.status_changed' && !STATUSES.has(data.status)) return bad('data.status invalid');
  if (type === 'agent.status_changed' && !text(data.name)) return bad('data.name required');
  return { ok: true, event: ev, known: true };
}

const bad = (error) => ({ ok: false, error });
