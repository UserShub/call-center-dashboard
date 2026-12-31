import { createServer } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { openDb } from './db.js';
import { validate } from './validate.js';
import { createReader } from './state.js';

const MAX_BODY = 256 * 1024;
const PUBLIC = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

export function createApp({ secret, dbPath = ':memory:', slaThreshold = 80, log = console }) {
  if (!secret) throw new Error('WEBHOOK_SECRET is required');
  const store = openDb(dbPath);
  const reader = createReader(store.db);
  const clients = new Set(); // SSE clients: { res, runId|null }
  let flushTimer = null;

  const json = (res, status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  };

  function verifySignature(raw, header) {
    if (typeof header !== 'string' || !/^sha256=[0-9a-fA-F]{64}$/.test(header)) return false;
    const given = Buffer.from(header.slice(7), 'hex');
    const want = createHmac('sha256', secret).update(raw).digest();
    return given.length === want.length && timingSafeEqual(given, want);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (ch) => {
        if (size > MAX_BODY) return;
        size += ch.length;
        if (size <= MAX_BODY) chunks.push(ch);
        else {
          chunks.length = 0;
          reject(Object.assign(new Error('too large'), { status: 413 }));
        }
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  // ---- live updates -------------------------------------------------------
  function sendSnapshot(client, runs, snapshots) {
    const runId = client.runId ?? runs[0]?.run_id;
    if (runId && !snapshots.has(runId)) snapshots.set(runId, reader.snapshot(runId, slaThreshold));
    const data = { snapshot: snapshots.get(runId) ?? null, runs, following_latest: client.runId === null };
    client.res.write(`event: snapshot\ndata: ${JSON.stringify(data)}\n\n`);
  }
  function scheduleFlush() {
    if (flushTimer || clients.size === 0) return;
    flushTimer = setTimeout(() => { // coalesce bursts: at most ~10 pushes/second
      flushTimer = null;
      if (clients.size === 0) return;
      const runs = reader.listRuns();
      const snapshots = new Map();
      for (const client of clients) sendSnapshot(client, runs, snapshots);
    }, 100);
  }
  const heartbeat = setInterval(() => { for (const c of clients) c.res.write(': ping\n\n'); }, 15000);
  heartbeat.unref();

  // ---- routes ---------------------------------------------------------------
  async function webhook(req, res) {
    let raw;
    try { raw = await readBody(req); } catch (e) {
      if (e.status === 413) res.setHeader('connection', 'close');
      return json(res, e.status ?? 400, { error: 'bad request' });
    }
    if (!verifySignature(raw, req.headers['x-signature'])) return json(res, 401, { error: 'invalid signature' });

    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return json(res, 400, { error: 'invalid json' }); }
    const v = validate(body);
    if (!v.ok) return json(res, 400, { error: v.error });
    if (!v.known) return json(res, 202, { status: 'ignored' }); // unknown type: acknowledge, do not store

    let status;
    try { status = store.ingest(v.event, raw.toString('utf8')); }
    catch (e) { log.error('ingest failed', e); return json(res, 500, { error: 'storage error' }); } // vendor will retry
    if (status === 'stored') scheduleFlush();
    return json(res, 200, { status });
  }

  function stream(res, url) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    res.write('retry: 2000\n\n');
    const client = { res, runId: url.searchParams.get('run_id') || null };
    clients.add(client);
    res.on('close', () => clients.delete(client));
    sendSnapshot(client, reader.listRuns(), new Map()); // immediately on (re)connect
  }

  async function serveStatic(res, file, type) {
    try {
      const data = await readFile(join(PUBLIC, file));
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
      res.end(data);
    } catch { json(res, 404, { error: 'not found' }); }
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      const { pathname } = url;
      if (req.method === 'POST' && pathname === '/webhooks/calls') return await webhook(req, res);
      if (req.method === 'GET') {
        if (pathname === '/healthz') return json(res, 200, { ok: true });
        if (pathname === '/api/stats') {
          const runId = url.searchParams.get('run_id');
          if (!runId) return json(res, 400, { error: 'run_id required' });
          return json(res, 200, reader.stats(runId));
        }
        if (pathname === '/api/runs') return json(res, 200, reader.listRuns());
        if (pathname === '/api/dashboard') {
          const runId = url.searchParams.get('run_id') || reader.latestRunId();
          return json(res, 200, runId ? reader.snapshot(runId, slaThreshold) : null);
        }
        if (pathname === '/api/stream') return stream(res, url);
        if (Object.hasOwn(STATIC, pathname)) return await serveStatic(res, ...STATIC[pathname]);
      }
      json(res, 404, { error: 'not found' });
    } catch (e) {
      log.error('request failed', e);
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
      else res.end();
    }
  });
  server.on('close', () => { clearInterval(heartbeat); clearTimeout(flushTimer); store.close(); });
  return server;
}
