import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createApp } from '../src/app.js';
import { run } from '../simulator/sim.mjs';

const SECRET = 'test-secret';
let server, base;

before(async () => {
  server = createApp({ secret: SECRET, log: { error() {} } });
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.closeAllConnections(); server.close(); });

const sign = (raw, secret = SECRET) => 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
async function post(body, { secret = SECRET, header } = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(`${base}/webhooks/calls`, {
    method: 'POST', body: raw,
    headers: { 'content-type': 'application/json', ...(header === null ? {} : { 'x-signature': header ?? sign(raw, secret) }) },
  });
  return res.status;
}
const stats = async (run) => (await fetch(`${base}/api/stats?run_id=${run}`)).json();
const ev = (run, n, type, at, extra = {}) => ({ event_id: `${run}-${n}`, run_id: run, type, occurred_at: at, ...extra });

// ---- the simulator itself, several seeds, every pack ----
for (const seed of [1, 2, 7, 42, 1234]) {
  test(`simulator: all checks pass (seed ${seed})`, async () => {
    const report = await run({ url: `${base}/webhooks/calls`, secret: SECRET, pack: 'all', seed, rate: 2000, settleMs: 50 });
    const failed = report.checks.filter((c) => !c.pass);
    assert.deepEqual(failed.map((c) => ({ check: c.check, wrong: c.wrong_metrics, delivery: c.delivery_problems })), []);
  });
}

// ---- request handling ----
test('wrong or missing signature -> 401 and nothing stored', async () => {
  const e = ev('sig', 1, 'call.queued', '2026-01-01T00:00:00Z', { call_id: 'c1', data: {} });
  assert.equal(await post(e, { secret: 'nope' }), 401);
  assert.equal(await post(e, { header: null }), 401);
  assert.equal(await post(e, { header: 'sha256=zz' }), 401);
  assert.equal((await stats('sig')).total_calls, 0);
});

test('malformed bodies -> 400 and nothing stored', async () => {
  const ok = { call_id: 'c1', data: {} };
  assert.equal(await post('{not json'), 400);
  assert.equal(await post(ev('bad', 1, 'call.queued', 'yesterday', ok)), 400);
  assert.equal(await post({ ...ev('bad', 2, 'call.queued', '2026-01-01T00:00:00Z', ok), event_id: undefined }), 400);
  assert.equal(await post(ev('bad', 3, 'call.queued', '2026-01-01T00:00:00Z', { data: {} })), 400); // no call_id
  assert.equal(await post(ev('bad', 4, 'call.answered', '2026-01-01T00:00:00Z', { call_id: 'c1' })), 400); // no agent
  assert.equal(await post(ev('bad', 5, 'call.ended', '2026-01-01T00:00:00Z', { call_id: 'c1', data: { reason: 'x' } })), 400);
  assert.equal(await post('[]'), 400);
  assert.equal((await stats('bad')).total_calls, 0);
});

test('unknown event type -> 2xx and ignored', async () => {
  assert.equal(await post(ev('unk', 1, 'call.transferred', '2026-01-01T00:00:00Z', { call_id: 'c1' })), 202);
  assert.equal((await stats('unk')).total_calls, 0);
});

test('empty run returns zeros; run_id is required', async () => {
  assert.deepEqual(await stats('never-seen'), {
    total_calls: 0, answered: 0, abandoned: 0, in_progress: 0, waiting: 0,
    avg_wait_seconds: 0, sla_percent: 0, agents: { available: 0, on_call: 0, break: 0, offline: 0 },
  });
  assert.equal((await fetch(`${base}/api/stats`)).status, 400);
});

// ---- state rules from the stats contract ----
test('missing call.queued: counted, no wait, outside SLA', async () => {
  const r = 'noq';
  await post(ev(r, 1, 'call.answered', '2026-01-01T00:00:10Z', { call_id: 'c1', agent_id: 'a1' }));
  await post(ev(r, 2, 'call.queued', '2026-01-01T00:00:00Z', { call_id: 'c2', data: {} }));
  await post(ev(r, 3, 'call.answered', '2026-01-01T00:00:05Z', { call_id: 'c2', agent_id: 'a1' }));
  const s = await stats(r);
  assert.equal(s.total_calls, 2);
  assert.equal(s.answered, 2);
  assert.equal(s.avg_wait_seconds, 5); // only c2 has a wait
  assert.equal(s.sla_percent, 50);     // c1 counts as outside SLA
});

test('call.ended completed without call.answered still counts as answered', async () => {
  const r = 'noans';
  await post(ev(r, 1, 'call.queued', '2026-01-01T00:00:00Z', { call_id: 'c1', data: {} }));
  await post(ev(r, 2, 'call.ended', '2026-01-01T00:01:00Z', { call_id: 'c1', data: { reason: 'completed' } }));
  const s = await stats(r);
  assert.equal(s.answered, 1);
  assert.equal(s.in_progress, 0);
  assert.equal(s.abandoned, 0);
});

test('agent status = latest occurred_at, regardless of arrival order', async () => {
  const r = 'agent';
  const st = (n, at, status) => ev(r, n, 'agent.status_changed', at, { agent_id: 'a1', data: { status, name: 'Ann' } });
  await post(st(2, '2026-01-01T00:02:00Z', 'break'));
  await post(st(1, '2026-01-01T00:01:00Z', 'on_call')); // older, arrives later
  assert.equal((await stats(r)).agents.break, 1);
  assert.equal((await stats(r)).agents.on_call, 0);
});

test('duplicates do not double count', async () => {
  const r = 'dup';
  const e = ev(r, 1, 'call.queued', '2026-01-01T00:00:00Z', { call_id: 'c1', data: {} });
  assert.equal(await post(e), 200);
  assert.equal(await post(e), 200);
  assert.equal((await stats(r)).total_calls, 1);
});

test('dashboard snapshot uses latest occurred_at as "now"', async () => {
  const r = 'dash';
  await post(ev(r, 1, 'call.queued', '2026-01-01T00:00:00Z', { call_id: 'c1', data: { from: '+1', queue: 'q' } }));
  await post(ev(r, 2, 'agent.status_changed', '2026-01-01T00:00:30Z', { agent_id: 'a1', data: { status: 'available', name: 'Ann' } }));
  const d = await (await fetch(`${base}/api/dashboard?run_id=${r}`)).json();
  assert.equal(d.waiting[0].waited_seconds, 30);
  assert.equal(d.agents[0].name, 'Ann');
});

test('SSE sends a snapshot immediately on connect', async () => {
  const res = await fetch(`${base}/api/stream?run_id=dash`);
  const reader = res.body.getReader();
  let text = '';
  while (!text.includes('event: snapshot')) text += new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  assert.match(text, /"run_id":"dash"/);
});
