import { beforeEach, describe, expect, it, vi } from 'vitest';

const e2b = vi.hoisted(() => {
  class CommandExitError extends Error {
    constructor(
      readonly exitCode: number,
      readonly stdout: string,
      readonly stderr: string,
    ) {
      super(`Command exited with ${exitCode}`);
    }
  }
  class TimeoutError extends Error {}
  /** What E2B throws when the stream ends because the sandbox went to sleep. */
  class SandboxNotRunningError extends TimeoutError {}
  const run = vi.fn();
  const connect = vi.fn();
  const constructorOptions: unknown[] = [];
  class Sandbox {
    readonly commands = { run, connect };
    constructor(options: unknown) {
      constructorOptions.push(options);
    }
  }
  return { CommandExitError, TimeoutError, SandboxNotRunningError, Sandbox, run, connect, constructorOptions };
});

vi.mock('e2b', () => ({
  CommandExitError: e2b.CommandExitError,
  TimeoutError: e2b.TimeoutError,
  Sandbox: e2b.Sandbox,
}));

import { attachViaE2BLease, execViaE2BLease } from './e2b-exec.js';

/** A started command whose wait settles with `outcome` after streaming `output`. */
function started(
  pid: number,
  outcome: () => Promise<{ exitCode: number; stdout: string; stderr: string }>,
  output?: string,
) {
  return async (_commandOrPid: unknown, options: { onStdout?: (chunk: string) => void }) => {
    if (output) options.onStdout?.(output);
    return { pid, wait: outcome };
  };
}

const SLEPT = 'the connection to sandbox sbx_1 ended before the stream completed';

const LEASE = {
  sandboxId: 'sbx_1',
  jwt: 'envd-access-token',
  wsEndpoint: 'https://49983-sbx-1.e2b.app',
  subprotocol: 'e2b-access-token',
  expiresAt: '2030-01-01T00:00:00.000Z',
};

describe('execViaE2BLease', () => {
  beforeEach(() => {
    e2b.run.mockReset();
    e2b.connect.mockReset();
    e2b.constructorOptions.length = 0;
  });

  it('authenticates directly to the leased sandbox and runs the command through envd', async () => {
    e2b.run.mockImplementation(started(41, async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }), 'ok'));
    const onStdout = vi.fn();

    const result = await execViaE2BLease(LEASE, {
      command: 'echo ok',
      cwd: '/workspace',
      env: { A: '1' },
      timeoutMs: 5_000,
      onStdout,
    });

    expect(e2b.constructorOptions).toEqual([
      {
        sandboxId: 'sbx_1',
        envdVersion: '0.4.0',
        envdAccessToken: 'envd-access-token',
        sandboxUrl: 'https://49983-sbx-1.e2b.app',
        validateApiKey: false,
      },
    ]);
    expect(e2b.run).toHaveBeenCalledWith(
      'echo ok',
      expect.objectContaining({ background: true, cwd: '/workspace', envs: { A: '1' }, timeoutMs: 5_000 }),
    );
    expect(result).toEqual({
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      truncated: false,
      timedOut: false,
    });
  });

  it('returns non-zero command exits as command results', async () => {
    e2b.run.mockImplementation(started(41, () => Promise.reject(new e2b.CommandExitError(7, 'out', 'err'))));

    await expect(execViaE2BLease(LEASE, { command: 'false' })).resolves.toEqual({
      exitCode: 7,
      stdout: 'out',
      stderr: 'err',
      truncated: false,
      timedOut: false,
    });
  });

  it('marks E2B timeouts as timed out and preserves streamed output', async () => {
    e2b.run.mockImplementation(
      started(41, () => Promise.reject(new e2b.TimeoutError('[deadline_exceeded] deadline exceeded')), 'partial'),
    );

    await expect(execViaE2BLease(LEASE, { command: 'sleep 10' })).resolves.toEqual({
      exitCode: null,
      stdout: 'partial',
      stderr: '',
      truncated: false,
      timedOut: true,
      closeReason: '[deadline_exceeded] deadline exceeded',
      pid: 41,
    });
  });

  it('reports a sandbox going to sleep as a dropped stream with the PID, not a timeout', async () => {
    e2b.run.mockImplementation(
      started(41, () => Promise.reject(new e2b.SandboxNotRunningError(`[unavailable] ${SLEPT}`)), 'partial'),
    );

    await expect(execViaE2BLease(LEASE, { command: 'pnpm build' })).resolves.toMatchObject({
      exitCode: null,
      stdout: 'partial',
      timedOut: false,
      pid: 41,
    });
  });
});

describe('attachViaE2BLease', () => {
  beforeEach(() => {
    e2b.connect.mockReset();
  });

  it('reattaches to the running command by PID and waits for it to end', async () => {
    e2b.connect.mockImplementation(started(41, async () => ({ exitCode: 0, stdout: 'rest', stderr: '' }), 'rest'));

    await expect(attachViaE2BLease(LEASE, { pid: 41, timeoutMs: 60_000 })).resolves.toEqual({
      exitCode: 0,
      stdout: 'rest',
      stderr: '',
      truncated: false,
      timedOut: false,
    });
    expect(e2b.connect).toHaveBeenCalledWith(41, expect.objectContaining({ timeoutMs: 60_000 }));
  });
});
