/**
 * The private process-lifecycle owner is driven directly here, with no MCP connection, so its
 * exit contract can be checked on its own: a graceful `beforeExit` runs the async teardown and
 * preserves the host's exit code, a callback that never settles is cut off by its `wait`, an
 * explicit `process.exit()` and the PM2 `shutdown` message stay synchronous, and a buffered
 * write reaches the parent before a manual exit (#29547).
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
const hostScript = fileURLToPath(new URL('../__fixtures__/process-hook-exit-host.ts', import.meta.url));

const TIMEOUT_MS = 15_000;

/** Runs the exit host for one mode, optionally sending an IPC message once it is ready. */
async function runExitHost(mode: string, { sendAfterReady }: { sendAfterReady?: string } = {}) {
  // An IPC channel keeps the child's event loop alive, so it is only opened for the mode that
  // needs it; the others must reach `beforeExit` on their own.
  const stdio: Array<'ignore' | 'pipe' | 'ipc'> = sendAfterReady === undefined ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', 'ipc'];
  const host = spawn(process.execPath, ['--import', 'tsx', hostScript, mode], {
    cwd: packageRoot,
    stdio,
  });
  let stdout = '';
  let stderr = '';
  let sent = false;
  host.stdout.on('data', chunk => {
    stdout += String(chunk);
    if (sendAfterReady !== undefined && !sent && stdout.includes('host: READY')) {
      sent = true;
      host.send(sendAfterReady);
    }
  });
  host.stderr.on('data', chunk => {
    stderr += String(chunk);
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    host.once('error', reject);
    host.once('close', code => resolve(code));
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const startedAt = Date.now();
    const code = await Promise.race([
      exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Exit host timed out (${mode}): ${stdout}\n${stderr}`)), TIMEOUT_MS);
      }),
    ]);
    return { code, stdout, stderr, elapsed: Date.now() - startedAt };
  } finally {
    clearTimeout(timer);
    host.kill('SIGKILL');
    await exited;
  }
}

describe.skipIf(process.platform === 'win32')('process lifecycle owner', () => {
  it('runs the async teardown on beforeExit and preserves the host exit code', async () => {
    const { code, stdout } = await runExitHost('before-exit');
    expect(stdout).toContain('hook: ran');
    expect(code).toBe(5);
  }, TIMEOUT_MS);

  it('ends the process at the wait bound when a callback never settles', async () => {
    const { code, elapsed } = await runExitHost('never-settling');
    expect(code).toBe(4);
    // The bound is 200ms; without it the process would hang until the test timeout.
    expect(elapsed).toBeLessThan(5000);
  }, TIMEOUT_MS);

  it('keeps an explicit process.exit() synchronous and preserves its code', async () => {
    const { code, stdout, stderr } = await runExitHost('explicit-exit');
    expect(code).toBe(7);
    expect(stdout).not.toContain('hook: ran');
    expect(stderr).toContain('SYNCHRONOUS TERMINATION NOTICE');
  }, TIMEOUT_MS);

  it('keeps the PM2 shutdown message synchronous and uses the host exit code', async () => {
    const { code, stdout, stderr } = await runExitHost('ipc-shutdown', { sendAfterReady: 'shutdown' });
    expect(code).toBe(9);
    expect(stdout).not.toContain('hook: ran');
    expect(stderr).toContain('SYNCHRONOUS TERMINATION NOTICE');
  }, TIMEOUT_MS);

  it('flushes buffered stdio before a manual exit', async () => {
    const { code, stdout } = await runExitHost('stdio-flush');
    expect(code).toBe(0);
    expect(stdout).toContain(`hook: flushed ${'x'.repeat(200_000)}`);
  }, TIMEOUT_MS);
});
