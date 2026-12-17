/**
 * The private process-lifecycle owner is driven directly here, with no MCP connection, so its
 * exit contract can be checked on its own: a graceful `beforeExit` runs the async teardown and
 * preserves the host's exit code, a callback that never settles is cut off by its `wait`, an
 * explicit `process.exit()` and the PM2 `shutdown` message stay synchronous, a buffered write
 * reaches the parent before a manual exit, a second signal during a teardown is absorbed
 * instead of reaching Node's default handler, and a release whose error reporter registers
 * another client leaves that client a full listener set (#29547).
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
const hostScript = fileURLToPath(new URL('../__fixtures__/process-hook-exit-host.ts', import.meta.url));

const TIMEOUT_MS = 15_000;

/** Reads a listener-count payload the host printed behind a `host: counts <stage> ` prefix. */
function hostCounts(stdout: string, stage: string): Record<string, number> {
  const prefix = `host: counts ${stage} `;
  const line = stdout.split('\n').find(candidate => candidate.startsWith(prefix));
  expect(line, `the host printed no "${prefix}" line`).toBeDefined();
  return JSON.parse((line ?? '').slice(prefix.length)) as Record<string, number>;
}

/** Runs the exit host for one mode, optionally sending an IPC message once it is ready, or one
 *  signal per marker as the marker appears in its output. */
async function runExitHost(
  mode: string,
  {
    sendAfterReady,
    signalAfter,
  }: {
    sendAfterReady?: string;
    signalAfter?: ReadonlyArray<{ marker: string; signal: NodeJS.Signals }>;
  } = {},
) {
  // An IPC channel keeps the child's event loop alive, so it is only opened for the mode that
  // needs it; the others must reach `beforeExit` on their own.
  const stdio: Array<'ignore' | 'pipe' | 'ipc'> =
    sendAfterReady === undefined ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', 'ipc'];
  const host = spawn(process.execPath, ['--import', 'tsx', hostScript, mode], {
    cwd: packageRoot,
    stdio,
  });
  let stdout = '';
  let stderr = '';
  let sent = false;
  let nextSignal = 0;
  host.stdout.on('data', chunk => {
    stdout += String(chunk);
    if (sendAfterReady !== undefined && !sent && stdout.includes('host: READY')) {
      sent = true;
      host.send(sendAfterReady);
    }
    const pending = signalAfter?.[nextSignal];
    if (pending !== undefined && stdout.includes(pending.marker)) {
      nextSignal += 1;
      host.kill(pending.signal);
    }
  });
  host.stderr.on('data', chunk => {
    stderr += String(chunk);
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    host.once('error', reject);
    host.once('close', (code, signal) => resolve({ code, signal }));
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const startedAt = Date.now();
    const { code, signal } = await Promise.race([
      exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Exit host timed out (${mode}): ${stdout}\n${stderr}`)), TIMEOUT_MS);
      }),
    ]);
    return { code, signal, stdout, stderr, elapsed: Date.now() - startedAt };
  } finally {
    clearTimeout(timer);
    host.kill('SIGKILL');
    await exited;
  }
}

describe.skipIf(process.platform === 'win32')('process lifecycle owner', () => {
  it(
    'runs the async teardown on beforeExit and preserves the host exit code',
    async () => {
      const { code, stdout } = await runExitHost('before-exit');
      expect(stdout).toContain('hook: ran');
      expect(code).toBe(5);
    },
    TIMEOUT_MS,
  );

  it(
    'ends the process at the wait bound when a callback never settles',
    async () => {
      const { code, elapsed } = await runExitHost('never-settling');
      expect(code).toBe(4);
      // The bound is 200ms; without it the process would hang until the test timeout.
      expect(elapsed).toBeLessThan(5000);
    },
    TIMEOUT_MS,
  );

  it(
    'keeps an explicit process.exit() synchronous and preserves its code',
    async () => {
      const { code, stdout, stderr } = await runExitHost('explicit-exit');
      expect(code).toBe(7);
      expect(stdout).not.toContain('hook: ran');
      expect(stderr).toContain('SYNCHRONOUS TERMINATION NOTICE');
    },
    TIMEOUT_MS,
  );

  it(
    'keeps the PM2 shutdown message synchronous and uses the host exit code',
    async () => {
      const { code, stdout, stderr } = await runExitHost('ipc-shutdown', { sendAfterReady: 'shutdown' });
      expect(code).toBe(9);
      expect(stdout).not.toContain('hook: ran');
      expect(stderr).toContain('SYNCHRONOUS TERMINATION NOTICE');
    },
    TIMEOUT_MS,
  );

  it(
    'flushes buffered stdio before a manual exit',
    async () => {
      const { code, stdout } = await runExitHost('stdio-flush');
      expect(code).toBe(0);
      expect(stdout).toContain(`hook: flushed ${'x'.repeat(200_000)}`);
    },
    TIMEOUT_MS,
  );

  it.each([
    { signal: 'SIGTERM' as const, exitCode: 143 },
    { signal: 'SIGINT' as const, exitCode: 130 },
    { signal: 'SIGHUP' as const, exitCode: 0 },
  ])(
    'absorbs a second $signal during the async teardown and keeps the original exit code',
    async ({ signal, exitCode }) => {
      const {
        code,
        signal: killedBy,
        stdout,
        elapsed,
      } = await runExitHost('repeat-signal', {
        signalAfter: [
          { marker: 'host: READY', signal },
          { marker: 'hook: start', signal },
        ],
      });
      expect(stdout).toContain('hook: start');
      expect(stdout).toContain('hook: finish');
      // Dying on the second signal would leave the teardown unfinished and report a signal.
      expect(killedBy).toBeNull();
      expect(code).toBe(exitCode);
      expect(elapsed).toBeGreaterThan(500);
    },
    TIMEOUT_MS,
  );

  it(
    'keeps a full listener set when the release-error reporter registers another client',
    async () => {
      const { code, stdout } = await runExitHost('reentrant-release');
      const baseline = hostCounts(stdout, 'baseline');
      const live = Object.fromEntries(Object.keys(baseline).map(event => [event, baseline[event] + 1]));

      // The reporter synchronously registered a new client, so the removal loop stopped instead of
      // stripping the events that client needs: every owned event keeps one listener.
      expect(hostCounts(stdout, 'reentered')).toEqual(live);
      // Releasing that registration removes the whole set again.
      expect(hostCounts(stdout, 'after-final-release')).toEqual(baseline);
      expect(code).toBe(0);
    },
    TIMEOUT_MS,
  );
});
