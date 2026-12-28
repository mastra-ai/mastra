import { ProcessHandle, SandboxProcessManager, UnsupportedStdinCloseError } from '@mastra/core/workspace';
import type { CommandResult, MastraSandbox, ProcessInfo, SpawnProcessOptions } from '@mastra/core/workspace';

/** A command as E2B's envd commands API reports it (`CommandHandle`), reduced to what is used here. */
export interface CommandsApiHandle {
  readonly pid: number;
  /** `undefined` while the command runs. */
  readonly exitCode?: number;
  /** Resolves on exit 0; rejects with a `CommandExitError`-shaped error otherwise. */
  wait(): Promise<{ exitCode: number }>;
}

export interface CommandsApiStreamOptions {
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
  timeoutMs?: number;
}

const KILL_DESCENDANTS_TIMEOUT_MS = 10_000;

/**
 * A shell command that kills every process `pid` started, at any depth, but
 * not `pid` itself. It pauses `pid` first: a wrapper like npm exits on its own
 * once its child dies, and `kill(pid)` would then report it wasn't running.
 */
function killDescendants(pid: number): string {
  return [
    `kill -STOP ${pid}`,
    // Pause each child before going deeper, so nothing can start new processes
    // meanwhile. The recursion runs in a subshell so it can't overwrite `child`.
    'kill_children() { for child in $(pgrep -P "$1"); do kill -STOP "$child"; (kill_children "$child"); kill -KILL "$child"; done; }',
    `kill_children ${pid}`,
    'true',
  ].join('\n');
}

/** The envd commands calls the process manager makes (E2B's `sandbox.commands`). */
export interface CommandsApi {
  run(
    command: string,
    opts: CommandsApiStreamOptions & {
      background: true;
      stdin?: boolean;
      cwd?: string;
      envs?: Record<string, string>;
      /** OS user to run the command as. Omitted when the provider has no user configured. */
      user?: string;
    },
  ): Promise<CommandsApiHandle>;
  connect(pid: number, opts?: CommandsApiStreamOptions): Promise<CommandsApiHandle>;
  /** Running commands only. */
  list(): Promise<Array<{ pid: number; cmd: string; args: string[] }>>;
  kill(pid: number): Promise<boolean>;
  sendStdin(pid: number, data: string): Promise<void>;
}

/**
 * Attaching sets no deadline of its own: without one the SDK cuts the stream
 * after 60s, and the manager enforces the process's own timeout by killing it.
 */
export const ATTACH_TIMEOUT_MS = 0;

/**
 * How long after a process's timeout E2B ends the command on its own. The
 * manager stops it first, children included, and reports the timeout; this is
 * the backstop for when the manager is gone, e.g. the host restarted. E2B stops
 * only the process itself, not what it started.
 */
export const SANDBOX_TIMEOUT_GRACE_MS = 5_000;

/**
 * Output callbacks for `run`/`connect` that hold output until the handle
 * exists. The SDK's handle reads events from construction, before `run()`
 * returns, so output that arrives with the start event reaches the
 * callbacks first.
 */
function outputUntilHandled() {
  let handle: CommandsApiProcessHandle | undefined;
  const early: Array<{ stream: 'stdout' | 'stderr'; data: string }> = [];
  return {
    onStdout: (data: string) => {
      if (handle) handle.emitStdout(data);
      else early.push({ stream: 'stdout', data });
    },
    onStderr: (data: string) => {
      if (handle) handle.emitStderr(data);
      else early.push({ stream: 'stderr', data });
    },
    handledBy<H extends CommandsApiProcessHandle>(created: H): H {
      for (const { stream, data } of early) {
        if (stream === 'stdout') created.emitStdout(data);
        else created.emitStderr(data);
      }
      early.length = 0;
      handle = created;
      return created;
    },
  };
}

/** envd runs every command as `/bin/bash -l -c <command>`; show the command itself. */
function commandOf(proc: { cmd: string; args: string[] }): string {
  const [flag, c, command] = proc.args;
  if (proc.cmd === '/bin/bash' && flag === '-l' && c === '-c' && command !== undefined && proc.args.length === 3) {
    return command;
  }
  return [proc.cmd, ...proc.args].join(' ');
}

export type CommandsApiOperation = 'spawn' | 'list' | 'connect' | 'kill' | 'sendStdin';

/**
 * A process started or attached through a {@link CommandsApi}. `kill` and
 * `sendStdin` go back through the manager, so they use whatever commands
 * handle the provider currently supplies.
 */
const SANDBOX_RESTARTED = 'The sandbox restarted, which stopped this process.';

export class CommandsApiProcessHandle extends ProcessHandle {
  readonly pid: string;
  /** The exit code `wait()` saw, for a handle that doesn't update its own. */
  private waitedExitCode?: number;
  /** Settles `wait()` when a sandbox restart stopped the process, since its stream never will. */
  private markRestarted?: () => void;
  private readonly restarted = new Promise<{ exitCode: number }>(resolve => {
    this.markRestarted = () => resolve({ exitCode: 1 });
  });
  /** Set once the process was killed for running past its timeout. */
  private timedOutAfter?: number;
  private timeoutTimer?: ReturnType<typeof setTimeout>;
  /** The kill the timeout started, settling once it's known whether the process was stopped. */
  private timeoutKill?: Promise<void>;
  constructor(
    protected inner: CommandsApiHandle,
    protected readonly manager: CommandsApiProcessManager<any>,
    private readonly startTime: number,
    private readonly stdinMode: SpawnProcessOptions['stdinMode'],
    options?: SpawnProcessOptions,
  ) {
    super(options);
    this.pid = String(inner.pid);
  }

  /** Read from the commands handle, so it reflects server-side state without `wait()`. */
  get exitCode(): number | undefined {
    const exitCode = this.inner.exitCode ?? this.waitedExitCode;
    return exitCode !== undefined && this.timedOutAfter !== undefined ? 124 : exitCode;
  }

  /** Kill the process once `ms` pass, reported the way the local sandbox reports a timeout. */
  killAfterTimeout(ms: number): void {
    this.timeoutTimer = setTimeout(() => {
      if (this.exitCode !== undefined) return;
      this.timedOutAfter = ms;
      this.timeoutKill = this.kill()
        .then(killed => {
          if (killed) this.emitTimeoutMessage();
          else this.timedOutAfter = undefined;
        })
        .catch(() => {
          this.timedOutAfter = undefined;
        });
    }, ms);
    this.timeoutTimer.unref?.();
  }

  /** Say why the process stopped, once, the way the local sandbox does. */
  private emitTimeoutMessage(): void {
    const message = `Process timed out after ${this.timedOutAfter}ms`;
    if (!this.stderr.includes(message)) this.emitStderr(`\n${message}`);
  }

  /** Wait for the process to exit. Providers whose output stream can drop while the process runs override this. */
  protected waitForExit(): Promise<{ exitCode: number }> {
    return this.inner.wait();
  }

  async wait(): Promise<CommandResult> {
    const result = await this.waitForExitResult();
    clearTimeout(this.timeoutTimer);
    // A process that exited on its own while its timeout kill was in flight wasn't timed out.
    await this.timeoutKill;
    if (this.timedOutAfter === undefined) return result;
    this.emitTimeoutMessage();
    return { ...result, success: false, exitCode: 124, stderr: this.stderr, killed: true, timedOut: true };
  }

  private async waitForExitResult(): Promise<CommandResult> {
    try {
      const result = await Promise.race([this.waitForExit(), this.restarted]);
      this.waitedExitCode = result.exitCode;
      return {
        success: result.exitCode === 0,
        exitCode: result.exitCode,
        stdout: this.stdout,
        stderr: this.stderr,
        executionTimeMs: Date.now() - this.startTime,
      };
    } catch (error) {
      // A non-zero exit rejects with a CommandExitError (`exitCode` directly);
      // some errors also carry the output in `result`.
      const errorObj = error as {
        exitCode?: number;
        error?: string;
        stdout?: string;
        stderr?: string;
        result?: { exitCode: number; error?: string; stdout: string; stderr: string };
      };
      const reportedExitCode = errorObj.result?.exitCode ?? errorObj.exitCode;
      // Only a confirmed timeout kill explains a stream ending without an exit code.
      if (reportedExitCode === undefined) await this.timeoutKill;
      // Only an error carrying an exit code proves the process ended. Without one
      // (the connection dropped, the sandbox can't be reached) the process may
      // still be running, so the error is passed on rather than reported as an
      // exit. A process this side stopped (its timeout, an abort) still reports.
      if (
        reportedExitCode === undefined &&
        this.exitCode === undefined &&
        this.timedOutAfter === undefined &&
        !this.killedByAbort
      ) {
        throw error;
      }
      if (reportedExitCode !== undefined) this.waitedExitCode = reportedExitCode;
      const exitCode = reportedExitCode ?? this.exitCode ?? 1;

      // If the stream callbacks were skipped, retain and dispatch the attached
      // output through the normal path so maxRetainedBytes still applies.
      const attachedStdout = errorObj.result?.stdout || errorObj.stdout;
      const attachedStderr = errorObj.result?.stderr || errorObj.stderr;
      if (!this.stdout && !this.stdoutTruncated && attachedStdout) this.emitStdout(attachedStdout);
      if (!this.stderr && !this.stderrTruncated && attachedStderr) this.emitStderr(attachedStderr);

      const stdout = this.stdout;
      const stderr = this.stderr;
      const terminalError =
        errorObj.result?.error || errorObj.error || (error instanceof Error ? error.message : String(error));
      const errorDetail = terminalError && !stderr.includes(terminalError) ? `Error: ${terminalError}` : '';

      return {
        success: false,
        exitCode,
        stdout,
        stderr: [stderr, errorDetail].filter(Boolean).join('\n'),
        executionTimeMs: Date.now() - this.startTime,
      };
    }
  }

  /**
   * The sandbox rebooted, which stopped this process without its stream reporting an exit.
   * Records it as ended so readers and waiters stop treating it as running. Kills nothing.
   */
  _handleSandboxRestart(): void {
    if (this.exitCode !== undefined) return;
    this.waitedExitCode = 1;
    this.emitStderr(`${this.stderr && !this.stderr.endsWith('\n') ? '\n' : ''}${SANDBOX_RESTARTED}\n`);
    this.markRestarted?.();
    this.notifyExited();
  }

  async kill(): Promise<boolean> {
    if (this.exitCode !== undefined) return false;
    return this.manager.runCommands('kill', async commands => {
      // envd signals only the process itself, so a wrapper like `npm run dev`
      // would leave the dev server it started running. Take those down first.
      // Best effort: failing to reach them mustn't stop the kill itself.
      try {
        const descendants = await commands.run(killDescendants(this.inner.pid), {
          background: true,
          stdin: false,
          timeoutMs: KILL_DESCENDANTS_TIMEOUT_MS,
          // Signal the tree as the same user that started it: a different user
          // cannot signal these processes, and the tree would be left running.
          ...(this.manager.defaultUser !== undefined && { user: this.manager.defaultUser }),
        });
        await descendants.wait();
      } catch {}
      return commands.kill(this.inner.pid);
    });
  }

  async sendStdin(data: string): Promise<void> {
    if (this.exitCode !== undefined) {
      throw new Error(`Process ${this.pid} has already exited with code ${this.exitCode}`);
    }
    // Spawned with stdin detached: there is nothing to write to. Match the
    // local and Docker handles, which reject rather than send input nowhere.
    if (this.stdinMode === 'ignore') {
      throw new Error(`Process ${this.pid} was not started with stdin support`);
    }
    await this.manager.runCommands('sendStdin', commands => commands.sendStdin(this.inner.pid, data));
  }

  async closeStdin(): Promise<void> {
    throw new UnsupportedStdinCloseError('The commands API does not expose a way to close stdin for a running command');
  }
}

export interface CommandsApiProcessManagerOptions {
  env?: Record<string, string | undefined>;
  /**
   * OS user every command this manager starts runs as. Providers pass the user
   * their sandbox is configured with; leaving it unset keeps the provider's own
   * default user.
   */
  user?: string;
}

/**
 * A process manager over E2B's envd commands API. Providers supply the
 * commands handle through {@link runCommands}; everything else is shared.
 */
export abstract class CommandsApiProcessManager<
  TSandbox extends MastraSandbox = MastraSandbox,
> extends SandboxProcessManager<TSandbox> {
  /** Read by {@link CommandsApiProcessHandle.kill}, which must run as the same user. */
  readonly defaultUser?: string;

  constructor({ user, ...options }: CommandsApiProcessManagerOptions = {}) {
    super(options);
    this.defaultUser = user;
  }

  /** Run `fn` against the provider's current commands handle. */
  abstract runCommands<T>(operation: CommandsApiOperation, fn: (commands: CommandsApi) => Promise<T>): Promise<T>;

  /** The sandbox rebooted and stopped every process; records them as ended. Kills nothing. */
  _handleSandboxRestart(): void {
    for (const handle of this._tracked.values()) {
      if (handle instanceof CommandsApiProcessHandle) handle._handleSandboxRestart();
    }
  }

  /** Wrap a started or attached command. Providers override this to supply their own handle. */
  protected createHandle(
    inner: CommandsApiHandle,
    stdinMode: SpawnProcessOptions['stdinMode'],
    options?: SpawnProcessOptions,
  ): CommandsApiProcessHandle {
    return new CommandsApiProcessHandle(inner, this, Date.now(), stdinMode, options);
  }

  /** Where a command runs when the caller gives no `cwd`. */
  protected defaultCwd(): string | undefined {
    return this.sandbox.workingDirectory;
  }

  async spawn(command: string, options: SpawnProcessOptions = {}): Promise<ProcessHandle> {
    // The base spawn wrapper already merged the sandbox env into options.env.
    const envs = Object.fromEntries(
      Object.entries({ ...options.env }).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    return this.runCommands('spawn', async commands => {
      const output = outputUntilHandled();
      const inner = await commands.run(command, {
        background: true,
        // `stdinMode: 'ignore'` closes stdin at spawn so a command that reads
        // it (a bare `cat`) sees EOF instead of blocking forever.
        stdin: options.stdinMode !== 'ignore',
        cwd: options.cwd ?? this.defaultCwd(),
        envs,
        // The SDK's `timeoutMs` ends the command (not its children) when it
        // passes, and without one it falls back to 60s. So without a timeout
        // it's 0, open-ended. With one, the manager stops the process and its
        // children (below), and E2B's deadline comes a little later, as a
        // backstop if the manager is gone.
        timeoutMs: options.timeout ? options.timeout + SANDBOX_TIMEOUT_GRACE_MS : 0,
        // Left off entirely when unset, so the provider keeps its own default user.
        ...(this.defaultUser !== undefined && { user: this.defaultUser }),
        onStdout: output.onStdout,
        onStderr: output.onStderr,
      });
      const handle = output.handledBy(this.createHandle(inner, options.stdinMode, options));
      this._tracked.set(handle.pid, handle);
      if (options.timeout) handle.killAfterTimeout(options.timeout);
      return handle;
    });
  }

  /**
   * Running processes as the VM reports them, plus exited processes this
   * manager still holds, so a finished command stays visible until it is released.
   */
  async list(): Promise<ProcessInfo[]> {
    const running = await this.runCommands('list', commands => commands.list());
    const infos: ProcessInfo[] = running.map(proc => ({
      pid: String(proc.pid),
      command: commandOf(proc),
      running: true,
    }));
    const listed = new Set(infos.map(info => info.pid));
    for (const [pid, handle] of this._tracked) {
      if (handle.exitCode === undefined || listed.has(pid)) continue;
      infos.push({ pid, command: handle.command, running: false, exitCode: handle.exitCode });
    }
    return infos;
  }

  /**
   * A tracked process, or one this manager didn't start, attached through
   * `connect`. Output from before attaching is not available.
   */
  // `options.release` is applied by the base class wrapper.
  async get(pid: string, _options?: { release?: boolean }): Promise<ProcessHandle | undefined> {
    const tracked = this._tracked.get(pid);
    if (tracked) return tracked;

    const numericPid = /^\d+$/.test(pid) ? Number(pid) : undefined;
    if (numericPid === undefined) return undefined;

    const output = outputUntilHandled();
    try {
      const inner = await this.runCommands('connect', commands =>
        commands.connect(numericPid, {
          onStdout: output.onStdout,
          onStderr: output.onStderr,
          timeoutMs: ATTACH_TIMEOUT_MS,
        }),
      );
      const handle = output.handledBy(this.createHandle(inner, undefined));
      this._tracked.set(handle.pid, handle);
      return handle;
    } catch {
      return undefined;
    }
  }
}
