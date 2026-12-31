import { spawnSync } from 'node:child_process';

const { WEBHOOK_SECRET, PORT = 3000 } = process.env;
if (!WEBHOOK_SECRET) {
  console.error('WEBHOOK_SECRET is not set. Copy .env.example to .env or export it.');
  process.exit(1);
}

const child = spawnSync(process.execPath, [
  'simulator/sim.mjs', '--url', `http://localhost:${PORT}/webhooks/calls`,
  '--secret', WEBHOOK_SECRET, '--pack', 'all', ...process.argv.slice(2),
], { stdio: 'inherit' });
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
