import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

import { MastraSandbox } from '@mastra/core/workspace';
import type { ProviderStatus } from '@mastra/core/workspace';
import { afterEach, describe, expect, it } from 'vitest';

import { CommandsApiProcessManager, SANDBOX_TIMEOUT_GRACE_MS } from './commands-api-process-manager';
import type { CommandsApi, CommandsApiHandle, CommandsApiOperation } from './commands-api-process-manager';

/** Shaped like the E2B SDK's CommandExitError. */
class CommandExitError extends Error {
  constructor(
    readonly exitCode: number,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(`exit status ${exitCode}`);
  }
}

type Listener = { onStdout?: (data: string) => void; onStderr?: (data: string) => void };

/**
 * A commands API over real host processes, answering the way envd does: a
 * background run streams output to callbacks, `wait` rejects on a non-zero
 * exit, `list` reports only running commands and `connect` attaches to one.
 */
class HostCommands implements CommandsApi {
  readonly children = new Map<
    number,
    { child: ChildProcess; cmd: string; listeners: Listener[]; done: Promise<number> }
  >();
  readonly calls: string[] = [];
  readonly connectTimeouts: Array<number | undefined> = [];
  /** The `user` each `run` was given, `undefined` when it set none. */
  readonly runUsers: Array<string | undefined> = [];
  /**
   * Hold `run`/`connect` back until the first output has been delivered, the
   * way the SDK does when output arrives with the start event: its handle
   * reads events from construction, before `run()` returns.
   */
  outputBeforeStart = false;
  /** The stream deadline each `run` was given. */
  readonly runTimeouts: Array<number | undefined> = [];

  async run(
    command: string,
    opts: Listener & {
      stdin?: boolean;
      cwd?: string;
      envs?: Record<string, string>;
      user?: string;
      timeoutMs?: number;
    },
  ) {
    this.calls.push('run');
    this.runUsers.push(opts.user);
    this.runTimeouts.push(opts.timeoutMs);
    // Own process group, so kill() takes down what `sh -c` forked too. Killing
    // only `sh` leaves e.g. dash's forked `sleep` holding the pipes open, and
    // `close` (which `done` waits on) never fires.
    const child = spawn('sh', ['-c', command], {
      detached: true,
      cwd: opts.cwd,
      env: { ...process.env, ...opts.envs },
      stdio: [opts.stdin === false ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    const listeners: Listener[] = [opts];
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      stdout += chunk;
      for (const l of listeners) l.onStdout?.(chunk.toString());
    });
    child.stderr!.on('data', (chunk: Buffer) => {
      stderr += chunk;
      for (const l of listeners) l.onStderr?.(chunk.toString());
    });
    const done = new Promise<number>(resolve =>
      child.on('close', (code, signal) => resolve(code ?? (signal ? 137 : 1))),
    );
    this.children.set(child.pid!, { child, cmd: command, listeners, done });
    // The connection deadline. On a Platform sandbox the process outlives it,
    // but nothing reads its output any more: its next write kills it.
    if (opts.timeoutMs) {
      setTimeout(() => {
        child.stdout!.destroy();
        child.stderr!.destroy();
      }, opts.timeoutMs);
    }
    if (this.outputBeforeStart) await this.firstOutput(child);
    return this.handle(child.pid!, done, () => ({ stdout, stderr }));
  }

  async connect(pid: number, opts: Listener & { timeoutMs?: number } = {}) {
    this.calls.push('connect');
    this.connectTimeouts.push(opts.timeoutMs);
    const entry = this.children.get(pid);
    if (!entry || entry.child.exitCode !== null) throw new Error(`process ${pid} not found`);
    entry.listeners.push(opts);
    if (this.outputBeforeStart) await this.firstOutput(entry.child);
    return this.handle(pid, entry.done, () => ({ stdout: '', stderr: '' }));
  }

  async list() {
    this.calls.push('list');
    return [...this.children]
      .filter(([, entry]) => entry.child.exitCode === null && entry.child.signalCode === null)
      .map(([pid, entry]) => ({ pid, cmd: 'sh', args: ['-c', entry.cmd] }));
  }

  /** Like envd, signals only the process itself, not what it started. */
  async kill(pid: number) {
    this.calls.push('kill');
    if (!this.children.has(pid)) return false;
    try {
      process.kill(pid, 'SIGKILL');
      return true;
    } catch {
      return false;
    }
  }

  async sendStdin(pid: number, data: string) {
    this.calls.push('sendStdin');
    this.children.get(pid)!.child.stdin!.write(data);
  }

  private firstOutput(child: ChildProcess): Promise<void> {
    return new Promise(resolve => {
      let remaining = 2;
      // Registered after the streaming listeners, so they have run by now.
      const arrived = () => {
        if (--remaining === 0) resolve();
      };
      child.stdout!.once('data', arrived);
      child.stderr!.once('data', arrived);
    });
  }

  /** Fails every wait the way a dropped connection does: no exit code, the process keeps running. */
  private dropWaits?: (error: Error) => void;
  private dropped = this.nextDrop();
  private nextDrop() {
    return new Promise<never>((_, reject) => (this.dropWaits = reject));
  }
  dropConnection() {
    this.dropped.catch(() => {});
    this.dropWaits!(new Error('the connection to the sandbox ended before the stream completed'));
    this.dropped = this.nextDrop();
  }

  private handle(pid: number, done: Promise<number>, output: () => { stdout: string; stderr: string }) {
    const dropped = this.dropped;
    let exitCode: number | undefined;
    void done.then(code => (exitCode = code));
    return {
      pid,
      get exitCode() {
        return exitCode;
      },
      async wait() {
        const code = await Promise.race([done, dropped]);
        if (code !== 0) throw new CommandExitError(code, output().stdout, output().stderr);
        return { exitCode: code };
      },
    } satisfies CommandsApiHandle;
  }

  stopAll() {
    for (const pid of this.children.keys()) killGroup(pid);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A killed process nobody has reaped yet is a zombie: it still takes signals but no longer runs.
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout?.trim();
  // Without `ps` there's no telling a zombie apart, so trust the signal.
  if (state === undefined) return true;
  return state !== '' && !state.startsWith('Z');
}

function killGroup(pid: number): boolean {
  try {
    process.kill(-pid, 'SIGKILL');
    return true;
  } catch {
    return false;
  }
}

class HostProcessManager extends CommandsApiProcessManager {
  readonly operations: CommandsApiOperation[] = [];

  constructor(
    readonly commands: HostCommands,
    options: { user?: string } = {},
  ) {
    super({ user: options.user });
  }

  runCommands<T>(operation: CommandsApiOperation, fn: (commands: CommandsApi) => Promise<T>): Promise<T> {
    this.operations.push(operation);
    return fn(this.commands);
  }
}

class TestSandbox extends MastraSandbox {
  readonly id = 'commands-api-test';
  readonly name = 'TestSandbox';
  readonly provider = 'test';
  status: ProviderStatus = 'pending';

  constructor(processes: HostProcessManager) {
    super({ name: 'TestSandbox', processes });
  }

  async start(): Promise<void> {}
}

let commands: HostCommands;

function setup(user?: string) {
  commands = new HostCommands();
  const processes = new HostProcessManager(commands, { user });
  new TestSandbox(processes);
  return processes;
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  expect(check()).toBe(true);
};

afterEach(() => commands?.stopAll());

describe('CommandsApiProcessManager', () => {
  it('streams output while the process is still running', async () => {
    const processes = setup();
    const handle = await processes.spawn('echo first; sleep 5; echo second');

    await until(() => handle.stdout === 'first\n');
    expect(handle.exitCode).toBeUndefined();
    await handle.kill();
  });

  it('maps a non-zero exit, keeping output that arrived only on the error', async () => {
    const processes = setup();
    const handle = await processes.spawn('echo out; echo err >&2; exit 3');

    const result = await handle.wait();
    expect(result).toMatchObject({ success: false, exitCode: 3, stdout: 'out\n' });
    expect(result.stderr).toContain('err\n');
    expect(handle.exitCode).toBe(3);
    expect(await processes.spawn('true').then(h => h.wait())).toMatchObject({ success: true, exitCode: 0 });
  });

  it('passes a dropped connection on instead of reporting it as an exit, and still finishes after an attach', async () => {
    const processes = setup();
    const handle = await processes.spawn('echo before; sleep 0.3; echo after');
    await until(() => handle.stdout === 'before\n');

    commands.dropConnection();
    await expect(handle.wait()).rejects.toThrow('connection to the sandbox ended');
    expect(handle.exitCode).toBeUndefined();

    // Another manager, as on another instance: this one already holds the handle.
    const other = new HostProcessManager(commands);
    new TestSandbox(other);
    const attached = await other.get(handle.pid);
    expect(await attached!.wait()).toMatchObject({ success: true, exitCode: 0, stdout: 'after\n' });
  });

  it('still reports a timeout when the connection drops as the process is stopped', async () => {
    const processes = setup();
    const handle = await processes.spawn('sleep 5', { timeout: 100 });
    // The stream ends before the kill can report an exit.
    const kill = commands.kill.bind(commands);
    commands.kill = async pid => {
      commands.dropConnection();
      return kill(pid);
    };

    expect(await handle.wait()).toMatchObject({ success: false, exitCode: 124, timedOut: true });
  });

  it("doesn't report a timeout when the timeout's kill fails as the connection drops", async () => {
    const processes = setup();
    const handle = await processes.spawn('sleep 5', { timeout: 100 });
    // The stream ends, then the kill reports it stopped nothing.
    commands.kill = async () => {
      commands.dropConnection();
      await new Promise(resolve => setTimeout(resolve, 50));
      return false;
    };

    await expect(handle.wait()).rejects.toThrow('connection to the sandbox ended');
    const [child] = [...commands.children.values()];
    expect(child!.child.exitCode).toBeNull();
    expect(child!.child.signalCode).toBeNull();
  });

  it('kills a running process through runCommands, and not one that has exited', async () => {
    const processes = setup();
    const handle = await processes.spawn('sleep 30');

    expect(await handle.kill()).toBe(true);
    expect((await handle.wait()).exitCode).toBe(137);
    expect(processes.operations).toContain('kill');

    const kills = commands.calls.filter(call => call === 'kill').length;
    expect(await handle.kill()).toBe(false);
    expect(commands.calls.filter(call => call === 'kill')).toHaveLength(kills);
  });

  it('stops what a killed process started, so `npm run dev` takes its dev server down with it', async () => {
    const processes = setup();
    // Another background process, which must survive: it's a sibling, not a child.
    const neighbor = await processes.spawn('sleep 300');
    // Shaped like `npm run dev`: wrapper -> `sh -c` -> server. Prints the
    // middle shell's pid, then the server's.
    const handle = await processes.spawn(`sh -c 'echo $$; sleep 300 & echo $!; sleep 300'; true`);
    await until(() => /^\d+\n\d+\n$/.test(handle.stdout));
    const [shell, server] = handle.stdout.trim().split('\n').map(Number) as [number, number];
    expect(isAlive(shell)).toBe(true);
    expect(isAlive(server)).toBe(true);

    expect(await handle.kill()).toBe(true);

    await until(() => !isAlive(shell) && !isAlive(server));
    expect((await handle.wait()).exitCode).toBe(137);
    expect(isAlive(neighbor.pid)).toBe(true);
    expect(neighbor.exitCode).toBeUndefined();
  });

  it('runs commands as the configured user, and the kill script as that same user', async () => {
    const processes = setup('agent');
    const handle = await processes.spawn('sleep 30');
    expect(commands.runUsers).toEqual(['agent']);

    // The kill script has to run as the user that started the tree: another
    // user cannot signal those processes, and they would outlive the kill.
    await handle.kill();
    expect(commands.runUsers).toEqual(['agent', 'agent']);
  });

  it('leaves the user to the provider when no user is configured', async () => {
    const processes = setup();
    const handle = await processes.spawn('true');

    await handle.wait();
    expect(commands.runUsers).toEqual([undefined]);
  });

  // A dev server started with a timeout used to lose its output stream when
  // the timeout passed, then die silently on its next log line (a Vite preview
  // went down on a later hot-reload update, and its handle still said running).
  it('stops a process when its timeout runs out, and reports the exit', async () => {
    const processes = setup();
    const started = Date.now();
    const handle = await processes.spawn('echo started; sleep 1.5; echo late; sleep 30', { timeout: 500 });

    await until(() => handle.stdout === 'started\n');
    await new Promise(resolve => setTimeout(resolve, 1000 - (Date.now() - started)));

    expect(handle.exitCode).toBe(124);
    // Said as soon as it's stopped, for a caller that reads output without waiting.
    expect(handle.stderr).toContain('Process timed out after 500ms');
    expect(processes.operations).toContain('kill');
    expect((await processes.list()).find(proc => proc.pid === handle.pid)).toMatchObject({ running: false });
    expect(await handle.wait()).toMatchObject({
      success: false,
      exitCode: 124,
      timedOut: true,
      stdout: 'started\n',
      stderr: expect.stringContaining('Process timed out after 500ms'),
    });
  });

  // If the manager is gone (e.g. the host restarted) the sandbox still stops a
  // process with a timeout, a little after the manager would have.
  it('gives the sandbox a backstop deadline a little after the timeout', async () => {
    const processes = setup();
    await (await processes.spawn('true')).wait();
    await (await processes.spawn('true', { timeout: 500 })).wait();

    // No timeout, no deadline: the stream stays open as long as the process runs.
    expect(commands.runTimeouts).toEqual([0, 500 + SANDBOX_TIMEOUT_GRACE_MS]);
  });

  it('leaves a process alone once it exits before its timeout', async () => {
    const processes = setup();
    const handle = await processes.spawn('echo done', { timeout: 300 });
    expect(await handle.wait()).toMatchObject({ success: true, exitCode: 0 });
    await new Promise(resolve => setTimeout(resolve, 400));

    expect(processes.operations).not.toContain('kill');
    expect(handle.exitCode).toBe(0);
  });

  it('writes stdin through runCommands, and refuses when stdin was detached', async () => {
    const processes = setup();
    const cat = await processes.spawn('cat');
    await cat.sendStdin('hello\n');
    await until(() => cat.stdout === 'hello\n');
    expect(processes.operations).toContain('sendStdin');

    const detached = await processes.spawn('sleep 30', { stdinMode: 'ignore' });
    await expect(detached.sendStdin('x')).rejects.toThrow('not started with stdin support');
  });

  it('attaches to a process it did not start, from then on', async () => {
    const processes = setup();
    const other = await commands.run('echo before; sleep 0.3; echo after; sleep 30', {});

    await new Promise(resolve => setTimeout(resolve, 100));
    const attached = await processes.get(String(other.pid));
    expect(attached?.pid).toBe(String(other.pid));
    await until(() => attached?.stdout === 'after\n');
    expect(commands.connectTimeouts).toEqual([0]);

    expect(await processes.get('not-a-pid')).toBeUndefined();
    expect(await processes.get('999999')).toBeUndefined();
  });

  it('keeps output that arrives before the start resolves', async () => {
    const processes = setup();
    commands.outputBeforeStart = true;
    const handle = await processes.spawn('echo early; echo warn >&2; sleep 0.2; echo late');
    const result = await handle.wait();
    expect(result).toMatchObject({ success: true, exitCode: 0 });
    expect(result.stdout).toBe('early\nlate\n');
    expect(result.stderr).toBe('warn\n');
  });

  it('keeps output that arrives before an attach resolves', async () => {
    const processes = setup();
    const other = await commands.run('sleep 0.2; echo attached; echo warn >&2; sleep 0.2', {});
    commands.outputBeforeStart = true;
    const handle = await processes.get(String(other.pid));
    expect(handle).toBeDefined();
    await handle!.wait();
    expect(handle!.stdout).toBe('attached\n');
    expect(handle!.stderr).toBe('warn\n');
  });

  it('lists exited processes it still holds until they are released', async () => {
    const processes = setup();
    const running = await processes.spawn('sleep 30');
    const finished = await processes.spawn('echo done');
    await finished.wait();

    const listed = await processes.list();
    expect(listed).toEqual(
      expect.arrayContaining([
        { pid: running.pid, command: 'sh -c sleep 30', running: true },
        { pid: finished.pid, command: 'echo done', running: false, exitCode: 0 },
      ]),
    );
    expect(listed).toHaveLength(2);

    await processes.get(finished.pid, { release: false });
    expect((await processes.list()).map(info => info.pid)).toContain(finished.pid);

    await processes.get(finished.pid);
    expect((await processes.list()).map(info => info.pid)).toEqual([running.pid]);
  });
});
