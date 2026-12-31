import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createApp } from '../src/app.js';
import { run } from '../simulator/sim.mjs';

const SECRET = 'test-secret';
let server, base;

before(async () => {
  server = createApp({ secret: SECRET, log: { error() {} } });
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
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
const queued = { from: '+15550100001', queue: 'support' };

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
  const e = ev('sig', 1, 'call.queued', '2026-01-01T00:00:00Z', { call_id: 'c1', data: queued });
  assert.equal(await post(e, { secret: 'nope' }), 401);
  assert.equal(await post(e, { header: null }), 401);
  assert.equal(await post(e, { header: 'sha256=zz' }), 401);
  const signature = sign(JSON.stringify(e));
  assert.equal(await post(e, { header: signature + 'gg' }), 401);
  assert.equal(await post(e, { header: signature + 'f' }), 401);
  assert.equal((await stats('sig')).total_calls, 0);
});

test('malformed bodies -> 400 and nothing stored', async () => {
  const ok = { call_id: 'c1', data: queued };
  assert.equal(await post('{not json'), 400);
  assert.equal(await post(ev('bad', 1, 'call.queued', 'yesterday', ok)), 400);
  assert.equal(await post({ ...ev('bad', 2, 'call.queued', '2026-01-01T00:00:00Z', ok), event_id: undefined }), 400);
  assert.equal(await post(ev('bad', 3, 'call.queued', '2026-01-01T00:00:00Z', { data: {} })), 400); // no call_id
  assert.equal(await post(ev('bad', 4, 'call.answered', '2026-01-01T00:00:00Z', { call_id: 'c1' })), 400); // no agent
  assert.equal(await post(ev('bad', 5, 'call.ended', '2026-01-01T00:00:00Z', { call_id: 'c1', data: { reason: 'x' } })), 400);
  assert.equal(await post('[]'), 400);
  assert.equal(await post(ev('bad', 6, 'call.queued', '2026-02-29T00:00:00Z', ok)), 400);
  assert.equal((await stats('bad')).total_calls, 0);
});

test('required fields are validated for each event type', async () => {
  const at = '2026-01-01T00:00:00Z';
  const r = 'required';
  const invalid = [
    ev(r, 1, 'call.queued', at, { call_id: 'c1', data: { queue: 'support' } }),
    ev(r, 2, 'call.queued', at, { call_id: 'c1', data: { from: '+1' } }),
    ev(r, 3, 'call.ringing', at, { call_id: 'c1' }),
    ev(r, 4, 'agent.status_changed', at, { agent_id: 'a1', data: { status: 'available' } }),
  ];
  for (const event of invalid) assert.equal(await post(event), 400);
  assert.deepEqual(await stats(r), await stats('never-seen'));
});

test('oversized body gets an HTTP response', async () => {
  assert.equal(await post('x'.repeat(256 * 1024 + 1)), 413);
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
  await post(ev(r, 2, 'call.queued', '2026-01-01T00:00:00Z', { call_id: 'c2', data: queued }));
  await post(ev(r, 3, 'call.answered', '2026-01-01T00:00:05Z', { call_id: 'c2', agent_id: 'a1' }));
  const s = await stats(r);
  assert.equal(s.total_calls, 2);
  assert.equal(s.answered, 2);
  assert.equal(s.avg_wait_seconds, 5); // only c2 has a wait
  assert.equal(s.sla_percent, 50);     // c1 counts as outside SLA
});

test('call.ended completed without call.answered still counts as answered', async () => {
  const r = 'noans';
  await post(ev(r, 1, 'call.queued', '2026-01-01T00:00:00Z', { call_id: 'c1', data: queued }));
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
  const e = ev(r, 1, 'call.queued', '2026-01-01T00:00:00Z', { call_id: 'c1', data: queued });
  assert.equal(await post(e), 200);
  assert.equal(await post(e), 200);
  assert.equal((await stats(r)).total_calls, 1);
});

test('queue details belong to the earliest queue event, regardless of arrival order', async () => {
  const time = '2026-01-01T00:00:00Z';
  const later = '2026-01-01T00:00:10Z';
  const queue = [{ at: time, from: '+1', queue: 'sales' }, { at: time, from: '+2', queue: 'support' },
    { at: later, from: '+0', queue: 'billing' }];
  for (const [index, order] of [queue, [...queue].reverse()].entries()) {
    const r = `queue-order-${index}`;
    for (const [eventIndex, { at, from, queue }] of order.entries()) {
      assert.equal(await post(ev(r, eventIndex, 'call.queued', at, { call_id: 'c1', data: { from, queue } })), 200);
    }
    const { waiting } = await (await fetch(`${base}/api/dashboard?run_id=${r}`)).json();
    assert.deepEqual(waiting[0], { call_id: 'c1', caller: '+1', queue: 'sales', waited_seconds: 10 });
  }
});

test('dashboard snapshot uses latest occurred_at as "now"', async () => {
  const r = 'dash';
  await post(ev(r, 1, 'call.queued', '2026-01-01T00:00:00Z', { call_id: 'c1', data: { from: '+1', queue: 'q' } }));
  await post(ev(r, 2, 'agent.status_changed', '2026-01-01T00:00:30Z', { agent_id: 'a1', data: { status: 'available', name: 'Ann' } }));
  const d = await (await fetch(`${base}/api/dashboard?run_id=${r}`)).json();
  assert.equal(d.waiting[0].waited_seconds, 30);
  assert.equal(d.agents[0].name, 'Ann');
});

test('pinned SSE snapshots include new runs and allow __runs as a run ID', async () => {
  const signal = AbortSignal.timeout(4000);
  const res = await fetch(`${base}/api/stream?run_id=__runs`, { signal });
  const stream = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = '';
  async function nextSnapshot(predicate) {
    for (;;) {
      const boundary = buffered.indexOf('\n\n');
      if (boundary === -1) {
        const { value, done } = await stream.read();
        assert.equal(done, false, 'SSE stream closed before sending a snapshot');
        buffered += value;
        continue;
      }
      const frame = buffered.slice(0, boundary);
      buffered = buffered.slice(boundary + 2);
      if (!frame.startsWith('event: snapshot\ndata: ')) continue;
      const payload = JSON.parse(frame.split('\ndata: ')[1]);
      if (predicate(payload)) return payload;
    }
  }
  try {
    const first = await nextSnapshot(() => true);
    assert.equal(first.snapshot.run_id, '__runs');
    assert.ok(Array.isArray(first.runs));
    assert.equal(first.following_latest, false);

    const at = '2026-01-01T00:00:00Z';
    const r = 'new-stream-run';
    assert.equal(await post(ev(r, 1, 'call.queued', at, { call_id: 'c1', data: queued })), 200);
    const next = await nextSnapshot(({ runs }) => runs.some(({ run_id }) => run_id === r));
    assert.equal(next.snapshot.run_id, '__runs');
  } finally {
    await stream.cancel();
  }
});
