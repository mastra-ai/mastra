import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The agent's local request inspector must not retain signed approval URLs.
// Disable account-level Full Capture separately before live use (verified during the live integration check).
const base = URL.parse(process.env.APPROVAL_BASE_URL ?? '');
if (
  !base ||
  base.protocol !== 'https:' ||
  base.username ||
  base.password ||
  base.pathname !== '/' ||
  base.search ||
  base.hash
) {
  throw new Error('Set APPROVAL_BASE_URL to the configured HTTPS ngrok origin');
}
const port = process.env.PORT || '4111';
if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('Invalid local Mastra port');
const child = spawn(
  'ngrok',
  [
    'http',
    `http://127.0.0.1:${port}`,
    `--url=${base.origin}`,
    ...(process.env.NGROK_CONFIG_FILE ? [`--config=${process.env.NGROK_CONFIG_FILE}`] : []),
    '--inspect=false',
    `--traffic-policy-file=${fileURLToPath(new URL('../config/ngrok-traffic-policy.json', import.meta.url))}`,
  ],
  { stdio: 'inherit', shell: false },
);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('error', () => {
  console.error('Unable to start the approval tunnel');
  process.exitCode = 1;
});
child.on('exit', code => {
  process.exitCode = code ?? 1;
});
