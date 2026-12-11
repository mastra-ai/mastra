import { tmpdir } from 'node:os';

import { describe, expect, it } from 'vitest';

import { BinaryTerminal } from './terminal-backend-binary.js';
import type { TerminalRunConfig } from './terminal-backend.js';

// These run real children in a PTY. The native binding is an optional install,
// so they are skipped where it is missing rather than failing the unit suite.
const hasPtyBinding = await import('@lydell/node-pty').then(
  () => true,
  () => false,
);

describe.skipIf(!hasPtyBinding)('BinaryTerminal', () => {
  const runConfig = { columns: 80, rows: 24, cwd: tmpdir(), env: {} } as TerminalRunConfig;
  const start = (script: string) => BinaryTerminal.start([process.execPath, '-e', script], runConfig);
  const waitForScreen = async (terminal: BinaryTerminal, text: string) => {
    await expect.poll(() => terminal.serialize().view, { timeout: 10_000 }).toContain(text);
  };

  it('fails when the app exits with an error after printing what the scenario expected', async () => {
    const terminal = await start(`console.log('ready'); process.exitCode = 23;`);
    await waitForScreen(terminal, 'ready');

    await expect(terminal.stop()).rejects.toThrow(/crashed: process exited with code 23[\s\S]*ready/);
    // The crash is reported once; later teardown calls stay quiet.
    await expect(terminal.stop()).resolves.toBeUndefined();
  });

  it('fails when the app exits with an error while it is being stopped', async () => {
    const terminal = await start(
      `process.on('SIGTERM', () => process.exit(23)); console.log('ready'); setInterval(() => {}, 1000);`,
    );
    await waitForScreen(terminal, 'ready');

    await expect(terminal.stop()).rejects.toThrow(/crashed: process exited with code 23/);
  });

  it('fails when the app dies from a signal the runner did not send', async () => {
    const terminal = await start(
      `process.on('SIGTERM', () => process.kill(process.pid, 'SIGKILL')); console.log('ready'); setInterval(() => {}, 1000);`,
    );
    await waitForScreen(terminal, 'ready');

    await expect(terminal.stop()).rejects.toThrow(/crashed: process exited with code 0 \(signal 9\)/);
  });

  it('stops a running app without reporting a crash', async () => {
    const graceful = await start(
      `process.on('SIGTERM', () => process.exit(0)); console.log('ready'); setInterval(() => {}, 1000);`,
    );
    const killed = await start(`console.log('ready'); setInterval(() => {}, 1000);`);
    await waitForScreen(graceful, 'ready');
    await waitForScreen(killed, 'ready');

    await expect(graceful.stop()).resolves.toBeUndefined();
    await expect(killed.stop()).resolves.toBeUndefined();
  });

  it('accepts an app that quit cleanly on its own', async () => {
    const terminal = await start(`console.log('bye');`);
    await waitForScreen(terminal, 'bye');

    await expect(terminal.stop()).resolves.toBeUndefined();
  });
});
