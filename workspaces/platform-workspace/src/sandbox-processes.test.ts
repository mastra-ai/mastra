import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { SANDBOX_TIMEOUT_GRACE_MS } from '@internal/workspace';
import type { CommandsApi, CommandsApiHandle } from '@internal/workspace';

import { SandboxError } from '@mastra/core/workspace';
import { AuthenticationError, SandboxNotRunningError, SandboxUnreachableError, TimeoutError } from 'e2b';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PlatformSandbox, SandboxDestroyedError, SandboxExecTransportError } from './sandbox.js';

type Listener = { onStdout?: (data: string) => void; onStderr?: (data: string) => void };
type Child = { child: ChildProcess; cmd: string; listeners: Listener[]; done: Promise<number> };

/** Shaped like the E2B SDK's CommandExitError. */
class CommandExitError extends Error {
  constructor(readonly exitCode: number) {
    super(`exit status ${exitCode}`);
  }
}

/**
 * One VM's processes, reached through a commands handle per lease. Each handle
 * answers the way envd did in the live probe: background runs stream output,
 * `list` reports running commands only, `connect` attaches to a running pid,
 * and a killed command's `wait` rejects with exit code -1.
 */
class HostVm {
  readonly children = new Map<number, Child>();
  readonly calls: string[] = [];
  readonly timeouts: Array<number | undefined> = [];
  readonly attachTimeouts: Array<number | undefined> = [];
  private streams = new Map<string, Array<(error?: Error) => void>>();

  /**
   * End every stream opened with `jwt` the way envd did when the probe's lease
   * reached its TTL: `wait()` rejects with an `[unavailable]` TimeoutError and
   * the process keeps running.
   */
  expire(jwt: string, error?: Error) {
    for (const end of this.streams.get(jwt) ?? []) end(error);
    this.streams.delete(jwt);
  }

  commandsFor(jwt: string, fail: Partial<Record<keyof CommandsApi, () => Error | undefined>> = {}): CommandsApi {
    const record = (name: keyof CommandsApi) => {
      this.calls.push(`${jwt} ${name}`);
      const error = fail[name]?.();
      if (error) throw error;
    };
    return {
      run: async (command, opts) => {
        record('run');
        this.timeouts.push(opts.timeoutMs);
        return this.run(command, opts, jwt);
      },
      connect: async (pid, opts = {}) => {
        record('connect');
        this.attachTimeouts.push(opts.timeoutMs);
        const entry = this.children.get(pid);
        if (!entry || !this.running(entry)) throw new Error(`process ${pid} not found`);
        entry.listeners.push(opts);
        return this.handle(pid, entry.done, jwt, opts);
      },
      list: async () => {
        record('list');
        return [...this.children]
          .filter(([, entry]) => this.running(entry))
          .map(([pid, entry]) => ({ pid, cmd: '/bin/bash', args: ['-l', '-c', entry.cmd] }));
      },
      kill: async pid => {
        record('kill');
        const entry = this.children.get(pid);
        return entry && this.running(entry) ? entry.child.kill('SIGKILL') : false;
      },
      sendStdin: async (pid, data) => {
        record('sendStdin');
        this.children.get(pid)!.child.stdin!.write(data);
      },
    };
  }

  run(command: string, opts: Listener & { stdin?: boolean; cwd?: string; envs?: Record<string, string> }, jwt = '') {
    const child = spawn('sh', ['-c', command], {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.envs },
      stdio: [opts.stdin === false ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    const listeners: Listener[] = [opts];
    child.stdout!.on('data', (chunk: Buffer) => listeners.forEach(l => l.onStdout?.(chunk.toString())));
    child.stderr!.on('data', (chunk: Buffer) => listeners.forEach(l => l.onStderr?.(chunk.toString())));
    const done = new Promise<number>(resolve =>
      child.on('close', (code, signal) => resolve(signal ? -1 : (code ?? 1))),
    );
    this.children.set(child.pid!, { child, cmd: command, listeners, done });
    return this.handle(child.pid!, done, jwt, opts);
  }

  private running(entry: Child) {
    return entry.child.exitCode === null && entry.child.signalCode === null;
  }

  private handle(pid: number, done: Promise<number>, jwt: string, listener: Listener): CommandsApiHandle {
    let exitCode: number | undefined;
    let streaming = true;
    // A handle learns the exit code from its stream, so not after the stream ended.
    void done.then(code => streaming && (exitCode = code));
    const ended = new Promise<never>((_, reject) => {
      const ends = this.streams.get(jwt) ?? [];
      ends.push(error => {
        streaming = false;
        const listeners = this.children.get(pid)?.listeners;
        if (listeners) listeners.splice(listeners.indexOf(listener), 1);
        reject(error ?? new TimeoutError('[unavailable] the connection to sandbox ended before the stream completed'));
      });
      this.streams.set(jwt, ends);
    });
    ended.catch(() => {});
    return {
      pid,
      get exitCode() {
        return exitCode;
      },
      async wait() {
        const code = await Promise.race([done, ended]);
        if (code !== 0) throw new CommandExitError(code);
        return { exitCode: code };
      },
    };
  }

  stopAll() {
    for (const { child } of this.children.values()) child.kill('SIGKILL');
  }
}

function json(body: unknown, init?: ResponseInit) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });
}

function e2bLease(jwt = 'envd-token-1') {
  return json({
    provider: 'e2b',
    sandboxId: 'sbx_1',
    providerResourceId: 'e2b_sbx_1',
    jwt,
    wsEndpoint: 'https://49983-e2b-sbx-1.e2b.app',
    subprotocol: 'e2b-access-token',
    expiresAt: '2030-01-01T00:00:00.000Z',
  });
}

const created = () => json({ id: 'sbx_1', createdAt: '2026-06-26T00:00:00.000Z' });
const isLeaseCall = (call: unknown[]) => String(call[0]).endsWith('/exec-lease');

const until = async (check: () => boolean) => {
  for (let i = 0; i < 300 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  expect(check()).toBe(true);
};

describe('PlatformSandbox.processes', () => {
  let vm: HostVm;

  beforeEach(() => {
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', 'https://proxy.test');
    vm = new HostVm();
  });

  afterEach(() => {
    vm.stopAll();
    vi.unstubAllEnvs();
  });

  /** What the proxy says about the VM; undefined is an older proxy that doesn't say. */
  let vmState: 'running' | 'paused' | undefined;
  beforeEach(() => {
    vmState = undefined;
  });

  function makeSandbox(
    fetchMock: ReturnType<typeof vi.fn>,
    commandsFor: (jwt: string) => CommandsApi = jwt => vm.commandsFor(jwt),
    options: { timeout?: number; workingDirectory?: string } = {},
  ) {
    const leases: string[] = [];
    const sandbox = new PlatformSandbox({
      accessToken: 'sk_test',
      projectId: 'proj_123',
      environmentId: 'env_123',
      ...options,
      // Asking whether the sandbox is asleep doesn't take a response from the queue.
      fetch: (async (input: unknown, init?: RequestInit) => {
        if (String(input).endsWith('/sandbox/sbx_1') && (init?.method ?? 'GET') === 'GET') {
          return json({ id: 'sbx_1', status: 'ready', ...(vmState && { state: vmState }) });
        }
        return fetchMock(input, init);
      }) as typeof fetch,
      e2bCommandsFactory: lease => {
        leases.push(lease.jwt);
        return commandsFor(lease.jwt);
      },
    });
    return { sandbox, leases };
  }

  const rotateLease = (sandbox: PlatformSandbox) => {
    (sandbox as unknown as { _lease: unknown })._lease = null;
  };

  it('runs a background process from a cwd relative to the working directory, and fails cleanly when it is missing', async () => {
    const workdir = realpathSync(mkdtempSync(join(tmpdir(), 'workdir-')));
    // Named after the unique temp dir, so no host directory can shadow the fallback.
    const repo = basename(workdir);
    mkdirSync(join(workdir, repo));
    try {
      const fetchMock = vi.fn().mockResolvedValueOnce(created()).mockResolvedValueOnce(e2bLease());
      const { sandbox } = makeSandbox(fetchMock, undefined, { workingDirectory: workdir });

      const inRepo = await sandbox.processes!.spawn('pwd', { cwd: `/${repo}` });
      await inRepo.wait();
      expect(inRepo.exitCode).toBe(0);
      expect(inRepo.stdout.trim()).toBe(join(workdir, repo));

      const missing = await sandbox.processes!.spawn('echo ran', { cwd: 'nope' });
      await missing.wait();
      expect(missing.exitCode).toBe(1);
      expect(missing.stdout).toBe('');
      expect(missing.stderr.trim()).toBe(`Working directory not found: ${join(workdir, 'nope')}`);
    } finally {
      rmSync(workdir, { recursive: true, force: true });
    }
  });

  it('streams output while a process runs, stops it, and lists what is running', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(created()).mockResolvedValueOnce(e2bLease());
    const { sandbox, leases } = makeSandbox(fetchMock);

    const handle = await sandbox.processes!.spawn('while true; do echo tick; echo tock >&2; sleep 0.05; done');
    await until(() => handle.stdout.includes('tick\n') && handle.stderr.includes('tock\n'));
    expect(handle.exitCode).toBeUndefined();
    // envd reports it as `/bin/bash -l -c <command>`; the list shows the command.
    expect(await sandbox.processes!.list()).toEqual([
      {
        pid: handle.pid,
        command: 'while true; do echo tick; echo tock >&2; sleep 0.05; done',
        running: true,
      },
    ]);

    expect(await sandbox.processes!.kill(handle.pid)).toBe(true);
    const finished = await sandbox.processes!.spawn('echo done');
    await finished.wait();
    expect(await sandbox.processes!.list()).toEqual([
      { pid: finished.pid, command: 'echo done', running: false, exitCode: 0 },
    ]);

    expect(fetchMock.mock.calls.filter(isLeaseCall)).toHaveLength(1);
    expect(leases).toEqual(['envd-token-1']);
  });

  it('keeps the sandbox awake for a background process whose limit outlasts the idle timeout', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(created()).mockResolvedValue(e2bLease());
    const { sandbox } = makeSandbox(fetchMock);

    await sandbox.processes!.spawn('pnpm build', { timeout: 20 * 60_000 });
    await sandbox.processes!.spawn('pnpm dev');

    const bodies = fetchMock.mock.calls.filter(isLeaseCall).map(call => call[1]?.body);
    // One lease asked to keep the sandbox up for the build's limit plus the 5-minute idle timeout;
    // the dev server, with no limit, asks for nothing.
    expect(bodies.filter(Boolean)).toEqual([JSON.stringify({ timeoutMs: 25 * 60_000 })]);
  });

  it('keeps the sandbox awake for a background process with a timeout, and lets it sleep under one without', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(created()).mockResolvedValue(e2bLease());
    const { sandbox } = makeSandbox(fetchMock, undefined, { timeout: 30 * 60_000 });

    const bodies = () =>
      fetchMock.mock.calls
        .filter(isLeaseCall)
        .map(call => call[1]?.body)
        .filter(Boolean);

    // Not even the sandbox's own command timeout keeps it awake for a dev server.
    await sandbox.processes!.spawn('pnpm dev');
    expect(bodies()).toEqual([]);

    await sandbox.processes!.spawn('pnpm build', { timeout: 30 * 60_000 });
    expect(bodies()).toEqual([JSON.stringify({ timeoutMs: 35 * 60_000 })]);
  });

  it('reports a running process as stopped once the sandbox restarts', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce(e2bLease())
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const { sandbox } = makeSandbox(fetchMock);

    const handle = await sandbox.processes!.spawn('sleep 30');
    expect(handle.exitCode).toBeUndefined();
    const waiting = handle.wait();

    // The reboot drops the process without its stream ever reporting an exit.
    await sandbox.restart();

    await expect(waiting).resolves.toMatchObject({ success: false, exitCode: 1 });

    const read = await sandbox.processes!.get(handle.pid);
    expect(read?.exitCode).toBe(1);
    expect(read?.stderr).toContain('The sandbox restarted, which stopped this process.');
    await expect(read!.whenExited()).resolves.toBeUndefined();
  });

  it('attaches to a process it did not start', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(created()).mockResolvedValueOnce(e2bLease());
    const { sandbox } = makeSandbox(fetchMock);
    await sandbox._start();
    const other = vm.run('sleep 0.2; echo later; sleep 30', {});

    const attached = await sandbox.processes!.get(String(other.pid));
    expect(attached?.pid).toBe(String(other.pid));
    await until(() => attached?.stdout === 'later\n');
    expect(vm.calls).toContain('envd-token-1 connect');
  });

  it('stops a process with the current lease, not the one it was started with', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce(e2bLease('first'))
      .mockResolvedValueOnce(e2bLease('second'));
    const { sandbox, leases } = makeSandbox(fetchMock);

    const handle = await sandbox.processes!.spawn('sleep 30');
    rotateLease(sandbox);
    expect(await handle.kill()).toBe(true);

    expect(leases).toEqual(['first', 'second']);
    // The run is the kill reaching the processes it started, on the same lease.
    expect(vm.calls).toEqual(['first run', 'second run', 'second kill']);
  });

  // The SDK's deadline cuts the output stream, not the process, which then
  // dies unseen on its next write. Timeouts are enforced by killing instead.
  it("puts a deadline on a process's output stream only as a backstop for its timeout", async () => {
    const { sandbox } = makeSandbox(vi.fn().mockResolvedValueOnce(created()).mockResolvedValue(e2bLease()));
    await (await sandbox.processes!.spawn('true')).wait();
    await (await sandbox.processes!.spawn('true', { timeout: 1_000 })).wait();

    const { sandbox: bounded } = makeSandbox(
      vi.fn().mockResolvedValueOnce(created()).mockResolvedValue(e2bLease()),
      undefined,
      { timeout: 5_000 },
    );
    await (await bounded.processes.spawn('true')).wait();

    // The sandbox's own timeout isn't a default for processes.
    expect(vm.timeouts).toEqual([0, 6_000, 0]);
  });

  it('keeps streaming after the lease the process started with expires', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce(e2bLease('first'))
      .mockResolvedValueOnce(e2bLease('second'));
    const { sandbox } = makeSandbox(fetchMock);

    const handle = await sandbox.processes!.spawn('echo before; read _; echo after');
    const waiting = handle.wait();
    await until(() => handle.stdout === 'before\n');

    rotateLease(sandbox);
    vm.expire('first');
    await until(() => vm.calls.includes('second connect'));
    await handle.sendStdin('go\n');

    expect(await waiting).toMatchObject({ success: true, stdout: 'before\nafter\n' });
    expect(vm.calls).toEqual(['first run', 'second list', 'second connect', 'second sendStdin']);
  });

  it('reports a failed wait when the process ended before it could be reattached', async () => {
    let releaseLease!: () => void;
    const secondLease = new Promise<Response>(resolve => (releaseLease = () => resolve(e2bLease('second'))));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce(e2bLease('first'))
      .mockReturnValueOnce(secondLease);
    const { sandbox } = makeSandbox(fetchMock);

    const handle = await sandbox.processes!.spawn('echo before; exec sleep 30');
    const waiting = handle.wait();
    await until(() => handle.stdout === 'before\n');

    rotateLease(sandbox);
    vm.expire('first');
    // It ends while nobody is attached, before the new lease arrives.
    const child = vm.children.get(Number(handle.pid))!;
    child.child.kill('SIGKILL');
    await child.done;
    releaseLease();

    const result = await waiting;
    expect(result).toMatchObject({ success: false, exitCode: 1 });
    expect(result.stderr).toContain('[unavailable]');
    expect(vm.calls).toEqual(['first run', 'second list']);

    // It reads as exited, so it stays listed until read and is then released.
    expect(handle.exitCode).toBe(1);
    expect(await sandbox.processes!.list()).toEqual([
      { pid: handle.pid, command: 'echo before; exec sleep 30', running: false, exitCode: 1 },
    ]);
    expect(await sandbox.processes!.get(handle.pid)).toBe(handle);
    expect(await sandbox.processes!.list()).toEqual([]);
  });

  describe('executeCommand through a sandbox sleep', () => {
    /** A sandbox that refuses every lease it slept under, the way envd does once it's paused. */
    function sleepingSandbox(fetchMock: ReturnType<typeof vi.fn>) {
      const slept = new Set<string>();
      const { sandbox, leases } = makeSandbox(fetchMock, jwt =>
        vm.commandsFor(jwt, {
          list: () => (slept.has(jwt) ? new TimeoutError('[unavailable] The sandbox was not found') : undefined),
        }),
      );
      const sleep = (jwt: string) => {
        slept.add(jwt);
        vmState = 'paused';
        vm.expire(jwt);
      };
      return { sandbox, leases, sleep };
    }

    const started = () => until(() => [...vm.children.values()].some(c => c.cmd.includes('echo before')));

    it('with a timeout, waits for the command on a fresh lease, which wakes the sandbox, instead of running it again', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(created())
        .mockResolvedValueOnce(e2bLease('first'))
        .mockResolvedValueOnce(e2bLease('second'));
      const { sandbox, sleep } = sleepingSandbox(fetchMock);

      const result = sandbox.executeCommand!('echo before; sleep 0.4; echo after', undefined, { timeout: 60_000 });
      await started();
      await new Promise(resolve => setTimeout(resolve, 100));
      sleep('first');

      expect(await result).toMatchObject({ success: true, exitCode: 0, stdout: 'before\nafter\n' });
      expect(vm.calls.filter(call => call.endsWith(' run'))).toEqual(['first run']);
      expect(vm.calls).toContain('second connect');
    });

    it('keeps the backstop deadline on the reattached stream of a timed command', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(created())
        .mockResolvedValueOnce(e2bLease('first'))
        .mockResolvedValueOnce(e2bLease('second'));
      const { sandbox, sleep } = sleepingSandbox(fetchMock);

      const result = sandbox.executeCommand!('echo before; sleep 0.4; echo after', undefined, { timeout: 60_000 });
      await started();
      sleep('first');
      await result;

      // Without it, a failed timeout kill would leave the replacement stream open-ended.
      const [deadline] = vm.attachTimeouts;
      expect(deadline).toBeGreaterThan(60_000);
      expect(deadline).toBeLessThanOrEqual(60_000 + SANDBOX_TIMEOUT_GRACE_MS);
    });

    it('keeps waiting through a second sleep that comes later', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const fetchMock = vi
          .fn()
          .mockResolvedValueOnce(created())
          .mockResolvedValueOnce(e2bLease('first'))
          .mockResolvedValueOnce(e2bLease('second'))
          .mockResolvedValueOnce(e2bLease('third'));
        const { sandbox, sleep } = sleepingSandbox(fetchMock);

        const result = sandbox.executeCommand!('echo before; sleep 0.6; echo after', undefined, { timeout: 60_000 });
        await started();
        await new Promise(resolve => setTimeout(resolve, 100));
        sleep('first');
        await until(() => vm.calls.includes('second connect'));
        // The reattached stream ran a while before the next sleep.
        vi.setSystemTime(Date.now() + 5 * 60_000);
        sleep('second');

        expect(await result).toMatchObject({ success: true, exitCode: 0, stdout: 'before\nafter\n' });
        expect(vm.calls).toContain('third connect');
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      [
        'a sandbox that stopped answering',
        () => new SandboxUnreachableError('the connection to sandbox ended before the stream completed'),
      ],
      ['a sandbox that went to sleep', () => new SandboxNotRunningError('The sandbox was not found')],
    ])('reattaches when the stream ends because of %s, without an [unavailable] code', async (_name, error) => {
      const fetchMock = vi.fn().mockResolvedValueOnce(created()).mockResolvedValue(e2bLease('first'));
      const { sandbox } = makeSandbox(fetchMock);

      const result = sandbox.executeCommand!('echo before; sleep 0.4; echo after', undefined, { timeout: 60_000 });
      await started();
      vm.expire('first', error());

      expect(await result).toMatchObject({ success: true, stdout: 'before\nafter\n' });
    });

    it('reports the sandbox as unresponsive, without reattaching, when the stream reached its own deadline', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(created()).mockResolvedValue(e2bLease('first'));
      const { sandbox } = makeSandbox(fetchMock);

      const result = sandbox.executeCommand!('echo before; sleep 0.4; echo after');
      await started();
      vm.expire('first', new TimeoutError('[deadline_exceeded] context deadline exceeded'));

      await expect(result).rejects.toMatchObject({ name: 'SandboxUnresponsiveError', code: 'SANDBOX_UNRESPONSIVE' });
      expect(vm.calls).not.toContain('first connect');
    });

    it("doesn't count a slow sandbox start against the command's limit", async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const slowCreate = new Promise<Response>(resolve => setTimeout(() => resolve(created()), 20_000));
        const fetchMock = vi.fn().mockReturnValueOnce(slowCreate).mockResolvedValue(e2bLease('first'));
        const { sandbox } = makeSandbox(fetchMock);

        const result = sandbox.executeCommand!('echo ok', undefined, { timeout: 5_000 });
        await vi.advanceTimersByTimeAsync(20_000);
        vi.useRealTimers();

        await expect(result).resolves.toMatchObject({ exitCode: 0, stdout: 'ok\n' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('gives up shortly after the command limit when the sandbox stops answering', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const fetchMock = vi.fn().mockResolvedValueOnce(created()).mockResolvedValue(e2bLease('first'));
        // A frozen sandbox: the command is never acknowledged.
        const { sandbox } = makeSandbox(fetchMock, jwt => ({
          ...vm.commandsFor(jwt),
          run: () => new Promise(() => {}),
        }));

        const result = sandbox.executeCommand!('echo ok', undefined, { timeout: 5_000 });
        const settled = vi.fn();
        result.then(settled, settled);

        await vi.advanceTimersByTimeAsync(14_000);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(result).rejects.toMatchObject({ name: 'SandboxUnresponsiveError', code: 'SANDBOX_UNRESPONSIVE' });
      } finally {
        vi.useRealTimers();
      }
    });

    it("fails as a transport error, not an exit, when the sandbox can't be reached", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(created())
        .mockResolvedValueOnce(e2bLease('first'))
        .mockImplementation(async () => e2bLease('later'));
      const { sandbox } = makeSandbox(fetchMock, jwt =>
        vm.commandsFor(jwt, { list: () => (jwt === 'first' ? undefined : new Error('connection refused')) }),
      );

      const result = sandbox.executeCommand!('echo before; sleep 0.4; echo after');
      await started();
      vm.expire('first');
      (sandbox as unknown as { _lease: unknown })._lease = null;

      // Both reattach tries failed: the second, on a fresh lease, couldn't reach the VM either.
      await expect(result).rejects.toMatchObject({
        name: 'SandboxExecTransportError',
        code: 'SANDBOX_CONNECTION_LOST',
        attempts: 2,
        wsEndpoint: 'https://49983-e2b-sbx-1.e2b.app',
      });
    });

    it('says the sandbox is gone when it was destroyed while asleep', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(created())
        .mockResolvedValueOnce(e2bLease('first'))
        .mockResolvedValueOnce(json({ error: { message: 'Gone', type: 'gone' } }, { status: 410 }));
      const { sandbox, sleep } = sleepingSandbox(fetchMock);

      const result = sandbox.executeCommand!('echo before; sleep 0.4; echo after', undefined, { timeout: 60_000 });
      await started();
      sleep('first');

      await expect(result).rejects.toBeInstanceOf(SandboxDestroyedError);
      await expect(result).rejects.toMatchObject({ code: 'SANDBOX_GONE' });
    });
  });

  describe('a process with no timeout lets the sandbox sleep', () => {
    function sleepingSandbox(fetchMock: ReturnType<typeof vi.fn>) {
      const slept = new Set<string>();
      const made = makeSandbox(fetchMock, jwt =>
        vm.commandsFor(jwt, {
          list: () => (slept.has(jwt) ? new TimeoutError('[unavailable] The sandbox was not found') : undefined),
        }),
      );
      const sleep = (jwt: string) => {
        slept.add(jwt);
        vmState = 'paused';
        vm.expire(jwt);
      };
      return { ...made, sleep };
    }

    it('fails the wait as asleep instead of waking the sandbox, and the process keeps running', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(created()).mockResolvedValueOnce(e2bLease('first'));
      const { sandbox, leases, sleep } = sleepingSandbox(fetchMock);

      const handle = await sandbox.processes!.spawn('echo before; sleep 5; echo after');
      const result = handle.wait();
      await until(() => handle.stdout === 'before\n');
      sleep('first');

      const error = await result.catch(e => e);
      expect(error).toBeInstanceOf(SandboxError);
      expect(error).toMatchObject({ code: 'SANDBOX_ASLEEP' });
      expect(error.message).toContain("It's paused, not ended");
      expect(leases).toEqual(['first']);
      expect(vm.calls).not.toContain('first connect');
      const child = [...vm.children.values()].find(c => c.cmd.includes('echo before'));
      expect(child?.child.exitCode).toBeNull();
      expect(child?.child.signalCode).toBeNull();
    });

    it('wakes the sandbox for a command run to completion, which a caller is waiting on', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(created())
        .mockResolvedValueOnce(e2bLease('first'))
        .mockResolvedValueOnce(e2bLease('second'));
      const { sandbox, sleep } = sleepingSandbox(fetchMock);
      const streamed: string[] = [];

      const result = sandbox.executeCommand('echo before; sleep 0.5; echo after', [], {
        onStdout: data => streamed.push(data),
      });
      await until(() => [...vm.children.values()].some(c => c.cmd.includes('echo before')));
      await new Promise(resolve => setTimeout(resolve, 100));
      sleep('first');

      expect(await result).toMatchObject({ success: true, exitCode: 0, stdout: 'before\nafter\n' });
      expect(streamed.join('')).toBe('before\nafter\n');
      expect(vm.calls.filter(call => call.endsWith(' run'))).toEqual(['first run']);
      expect(vm.calls).toContain('second connect');
    });

    it("settles the asleep error's woken promise only once a later wait wakes the sandbox", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(created())
        .mockResolvedValueOnce(e2bLease('first'))
        .mockResolvedValueOnce(e2bLease('second'));
      const { sandbox, sleep } = sleepingSandbox(fetchMock);

      const handle = await sandbox.processes!.spawn('echo before; sleep 0.5; echo after');
      const first = handle.wait();
      await until(() => handle.stdout === 'before\n');
      sleep('first');
      const error = await first.catch(e => e);
      expect(error).toMatchObject({ code: 'SANDBOX_ASLEEP' });
      let woken = false;
      void error.woken.then(() => (woken = true));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(woken).toBe(false);

      expect(await handle.wait()).toMatchObject({ success: true, exitCode: 0 });
      expect(woken).toBe(true);
    });

    it('takes E2B saying the sandbox is not running as asleep, without asking the proxy', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(created()).mockResolvedValueOnce(e2bLease('first'));
      const { sandbox, leases } = makeSandbox(fetchMock);

      const handle = await sandbox.processes!.spawn('echo before; sleep 5; echo after');
      const result = handle.wait();
      await until(() => handle.stdout === 'before\n');
      vm.expire('first', new SandboxNotRunningError('The sandbox was not found'));

      await expect(result).rejects.toMatchObject({ code: 'SANDBOX_ASLEEP' });
      expect(leases).toEqual(['first']);
    });

    it('wakes the sandbox for the next wait someone asks for, and finishes the process', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(created())
        .mockResolvedValueOnce(e2bLease('first'))
        .mockResolvedValueOnce(e2bLease('second'));
      const { sandbox, leases, sleep } = sleepingSandbox(fetchMock);

      const handle = await sandbox.processes!.spawn('echo before; read _; echo after');
      const first = handle.wait();
      await until(() => handle.stdout === 'before\n');
      sleep('first');
      await expect(first).rejects.toMatchObject({ code: 'SANDBOX_ASLEEP' });
      expect(handle.exitCode).toBeUndefined();

      const second = handle.wait();
      await until(() => vm.calls.includes('second connect'));
      await handle.sendStdin('go\n');
      expect(await second).toMatchObject({ success: true, stdout: 'before\nafter\n' });
      expect(leases).toEqual(['first', 'second']);
    });

    it('reattaches without waking when the proxy says the sandbox is still running', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(created()).mockResolvedValue(e2bLease('first'));
      const { sandbox } = makeSandbox(fetchMock);
      vmState = 'running';

      const result = sandbox.executeCommand!('echo before; sleep 0.4; echo after');
      await until(() => [...vm.children.values()].some(c => c.cmd.includes('echo before')));
      vm.expire('first');

      expect(await result).toMatchObject({ success: true, stdout: 'before\nafter\n' });
    });
  });

  it('tries the reattach again on the next wait when the VM could not be reached', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce(e2bLease('first'))
      .mockImplementation(async () => e2bLease('second'));
    let unreachable = true;
    const { sandbox } = makeSandbox(fetchMock, jwt =>
      vm.commandsFor(jwt, {
        list: () => (jwt === 'second' && unreachable ? new Error('connection refused') : undefined),
      }),
    );

    const handle = await sandbox.processes!.spawn('echo before; read _; echo after');
    const first = handle.wait();
    await until(() => handle.stdout === 'before\n');

    rotateLease(sandbox);
    vm.expire('first');
    // Not an exit: the process may still be running, so the wait fails instead of inventing a code.
    await expect(first).rejects.toThrow('[unavailable]');
    expect(handle.exitCode).toBeUndefined();

    unreachable = false;
    const second = handle.wait();
    await until(() => vm.calls.includes('second connect'));
    await handle.sendStdin('go\n');
    expect(await second).toMatchObject({ success: true, stdout: 'before\nafter\n' });
  });

  it('turns a 410 lease into SandboxDestroyedError and clears state', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce(json({ error: { message: 'Gone', type: 'gone' } }, { status: 410 }));
    const { sandbox } = makeSandbox(fetchMock);
    await sandbox._start();

    const error = await sandbox.processes!.spawn('sleep 1').catch(e => e);
    expect(error).toBeInstanceOf(SandboxDestroyedError);
    expect(error).toMatchObject({ sandboxId: 'sbx_1', command: 'processes.spawn', attempts: 1 });
    expect((sandbox as unknown as { _sandboxId: unknown })._sandboxId).toBeUndefined();
    expect((sandbox as unknown as { _lease: unknown })._lease).toBeNull();
    expect(sandbox.status).toBe('stopped');
    expect(vm.calls).toEqual([]);
  });

  it('retries a spawn exactly once after envd rejects the token', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce(e2bLease('stale'))
      .mockResolvedValueOnce(e2bLease('fresh'));
    const { sandbox, leases } = makeSandbox(fetchMock, jwt =>
      vm.commandsFor(jwt, jwt === 'stale' ? { run: () => new AuthenticationError('HTTP 401') } : {}),
    );

    const handle = await sandbox.processes!.spawn('echo ok');
    expect((await handle.wait()).stdout).toBe('ok\n');
    expect(leases).toEqual(['stale', 'fresh']);
    expect(vm.calls).toEqual(['stale run', 'fresh run']);
  });

  it('gives up after a second token rejection', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce(e2bLease('a'))
      .mockResolvedValueOnce(e2bLease('b'));
    const { sandbox } = makeSandbox(fetchMock, jwt =>
      vm.commandsFor(jwt, { run: () => new AuthenticationError('HTTP 401') }),
    );

    await expect(sandbox.processes!.spawn('echo ok')).rejects.toBeInstanceOf(AuthenticationError);
    expect(vm.calls).toEqual(['a run', 'b run']);
  });

  it('never replays a spawn or a kill after a connection error', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(created())
      .mockImplementation(async () => e2bLease());
    let failKill = false;
    const { sandbox } = makeSandbox(fetchMock, jwt =>
      vm.commandsFor(jwt, {
        run: () => new Error('socket hang up'),
        kill: () => (failKill ? new Error('socket hang up') : undefined),
      }),
    );

    await expect(sandbox.processes!.spawn('echo ok')).rejects.toThrow('socket hang up');
    expect(vm.calls.filter(call => call.endsWith(' run'))).toHaveLength(1);

    const other = vm.run('sleep 30', {});
    const attached = await sandbox.processes!.get(String(other.pid));
    failKill = true;
    await expect(attached!.kill()).rejects.toThrow('socket hang up');
    expect(vm.calls.filter(call => call.endsWith(' kill'))).toHaveLength(1);
  });
});
