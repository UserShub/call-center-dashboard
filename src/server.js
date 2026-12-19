import { createApp } from './app.js';

const secret = process.env.WEBHOOK_SECRET;
if (!secret) {
  console.error('WEBHOOK_SECRET is not set. Copy .env.example to .env or export it.');
  process.exit(1);
}
const port = Number(process.env.PORT ?? 3000);
const server = createApp({
  secret,
  dbPath: process.env.DB_PATH ?? './data/calls.db',
  slaThreshold: Number(process.env.SLA_ALERT_THRESHOLD ?? 80),
});
server.listen(port, '0.0.0.0', () => console.log(`listening on :${port}`));

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { server.close(() => process.exit(0)); server.closeAllConnections(); });
}
