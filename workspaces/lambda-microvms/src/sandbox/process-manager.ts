/**
 * Processes in the MicroVM through sandboxd's long-poll API: spawn returns at once, and a reader pulls output into the
 * handle until the process is done. sandboxd keeps the output until the process is released, so a handle found again
 * later (`get` after the host restarts) reads from the start.
 *
 * sandboxd enforces each command's time limit (the caller's `timeout`, else 5 minutes, as E2B): at the limit it ends
 * the processes in the command's session, and the command exits 124 if its main process still runs. The limit ends when
 * the command's output closes. `timeout: 0` asks for none.
 *
 * Lambda MicroVMs counts only endpoint traffic as activity, so an attached reader's long poll keeps the VM from being
 * suspended as idle mid-command. Work nothing reads (`setsid`, a job detached from its output) keeps nothing awake: it
 * is suspended with the VM and runs on when it resumes. `stop()` pauses every reader until the next `start()`.
 */
import { ProcessHandle, SandboxProcessManager } from '@mastra/core/workspace';
import type { CommandResult, ProcessInfo, SpawnProcessOptions } from '@mastra/core/workspace';
import { MicrovmGoneError, SandboxdError, sleep } from './endpoint';
import type { Endpoint } from './endpoint';
import type { LambdaMicrovmSandbox } from './index';

/** How long one output poll is held in sandboxd (it caps this at its own LIMITS.maxWaitMs, 25 s). */
const POLL_WAIT_MS = 20_000;
/**
 * @internal How long a lookup waits (ms) to read a finished process's output and exit before it returns the handle
 * anyway. Tests shorten it.
 */
export const lookupTiming = { settleMs: 5_000 };
/** A failed poll is retried after this pause, doubled on each failure in a row up to the cap. */
const POLL_RETRY_MS = 1_000;
const POLL_RETRY_MAX_MS = 30_000;
/** While AWS says the VM is suspended (by someone else), the reader checks back this often; it never resumes it. */
const SUSPENDED_POLL_MS = 5_000;
const SUSPENDED_POLL_MAX_MS = 60_000;

interface OutputReply {
  chunks: { s: 'o' | 'e'; d: string }[];
  next: number;
  dropped?: number;
  /** False once the process and whatever it left behind holding its output are done. */
  running?: boolean;
  exitCode?: number;
  /** It reached its time limit, and sandboxd ended what it started. */
  timedOut?: boolean;
}

/** A process as sandboxd lists it: `id` is sandboxd's own (never reused), `pid` the OS's. */
interface SandboxdProcess {
  id: string;
  pid: string;
  command: string;
  running: boolean;
  exitCode?: number;
  timedOut?: boolean;
}

/**
 * A process in one VM. The handle holds the endpoint of the VM it runs in, never the sandbox's current one: when that
 * VM ends, the handle ends with it (with the exit sandboxd reported (usually 143, from its terminate hook), else 137) and never reaches a process on a VM that replaced it. It names the
 * process by sandboxd's own id, so a reused OS pid never reattaches it to another process.
 */
export class LambdaMicrovmProcessHandle extends ProcessHandle {
  readonly pid: string;
  /** sandboxd's id for the process. */
  readonly ref: string;
  #exitCode: number | undefined;
  /** The exit code sandboxd reported, once it has: what `wait()` returned, kept even if the VM ends before the output closes. */
  #reported: number | undefined;
  #exited: Promise<number>;
  #reportExit!: (code: number) => void;
  #startedAt = Date.now();
  #timedOut = false;
  #stopped = false;
  #paused?: { promise: Promise<void>; resume: () => void };
  #wake?: () => void;
  #done: Promise<number>;

  constructor(
    pid: string,
    ref: string,
    readonly endpoint: Endpoint,
    private readonly stdinMode: 'pipe' | 'ignore' | undefined,
    options?: SpawnProcessOptions,
  ) {
    super(options);
    this.pid = pid;
    this.ref = ref;
    this.#exited = new Promise<number>(resolve => (this.#reportExit = resolve));
    this.#done = this.#pump().then(code => (this.#reportExit(code), code));
  }

  /** Settles when the reader finishes: the process is done, and its output and exit code are read. */
  get done(): Promise<number> {
    return this.#done;
  }

  /** Wait (up to `ms`) for the reader to finish: for a process already done, its one poll reads the output and the exit. */
  async settled(ms: number): Promise<void> {
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.#done, new Promise<void>(resolve => (t = setTimeout(resolve, ms)))]);
    clearTimeout(t);
  }

  /**
   * Set once the process is done: it exited and nothing it left behind (`cmd &`) still holds its output. Until then the
   * handle counts as running, so `kill()` still reaches what it left behind, as with Mastra's local process manager;
   * `wait()` returns at the exit itself.
   */
  get exitCode(): number | undefined {
    return this.#exitCode;
  }

  /** End the handle: with the exit code sandboxd already reported, else `code` (137 when the VM or process went away). */
  #end(code: number): number {
    this.#setExit(this.#reported ?? code);
    this.#reportExit(this.#exitCode!);
    return this.#exitCode!;
  }

  /**
   * Record the exit, and tell the base class it happened: it is often after `wait()` returned (something the command
   * left behind held the output), and the process manager keeps the run's abort listener until then.
   */
  #setExit(code: number): void {
    this.#exitCode ??= code;
    this.#notifyExited();
  }

  /**
   * Tell the base class the process is gone, where it can be told: `notifyExited()` is in `@mastra/core` 1.88.0-alpha.6
   * and later, and the peer range starts at 1.80.0, where the process manager drops its abort listener at `wait()`.
   */
  #notifyExited(): void {
    (this as unknown as { notifyExited?: () => void }).notifyExited?.();
  }

  /** Wait while paused, or until `ms` passes (or the reader is paused, resumed or stopped meanwhile). */
  async #rest(ms: number): Promise<void> {
    if (this.#paused) return this.#paused.promise;
    await new Promise<void>(resolve => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        resolve();
      }
      this.#wake = done;
    });
    this.#wake = undefined;
  }

  /**
   * Pull output until the process is done. A poll that fails is retried; it never resumes a suspended VM (the owner
   * suspended it, and the process is frozen with it), it waits for the VM to run again. Only a gone VM ends it (137, or the exit its terminate hook gave),
   * including one the sandbox ended because it stopped answering (Endpoint `unresponsive`).
   */
  async #pump(): Promise<number> {
    let since = 0;
    let exitKnown = false;
    let failures = 0;
    for (;;) {
      if (this.#paused) await this.#paused.promise;
      if (this.#stopped) return this.#exitCode ?? -1;
      let r: OutputReply;
      try {
        r = await this.endpoint.json<OutputReply>(`/v1/processes/${this.ref}/output`, {
          query: { since, waitMs: POLL_WAIT_MS, exited: exitKnown ? 1 : undefined },
          resume: false,
        });
        failures = 0;
      } catch (e) {
        if (this.#stopped) return this.#exitCode ?? -1;
        // 404: sandboxd no longer has it (released or dropped), so it will never report an end: the handle ends as killed.
        if (e instanceof SandboxdError && e.status === 404) return this.#end(137);
        if (this.#paused) continue;
        const state = e instanceof MicrovmGoneError ? e : await this.endpoint.state().catch((err: unknown) => err);
        if (state instanceof MicrovmGoneError) {
          this.emitStderr(`\n[the sandbox ended: ${state.message}]\n`);
          return this.#end(137);
        }
        const suspended = state === 'SUSPENDED' || state === 'SUSPENDING';
        const base = suspended ? SUSPENDED_POLL_MS : POLL_RETRY_MS;
        const max = suspended ? SUSPENDED_POLL_MAX_MS : POLL_RETRY_MAX_MS;
        await this.#rest(Math.min(max, base * 2 ** failures++));
        continue;
      }
      if (this.#stopped) return this.#exitCode ?? -1;
      if (r.dropped) this.emitStderr(`\n[${r.dropped} characters of output were dropped before they could be read]\n`);
      for (const c of r.chunks) {
        if (c.s === 'o') this.emitStdout(c.d);
        else this.emitStderr(c.d);
      }
      since = r.next;
      if (r.timedOut) this.#timedOut = true;
      if (r.exitCode !== undefined) {
        // wait() returns at the exit; the handle counts as running until the output closes too.
        if (!exitKnown) {
          this.#reported = r.exitCode;
          this.#reportExit(r.exitCode);
        }
        exitKnown = true;
        if (r.running === false) {
          this.#setExit(r.exitCode);
          return r.exitCode;
        }
      }
    }
  }

  /** ProcessHandle's constructor wraps this with the output callbacks, the abort signal and the output limits. */
  override async wait(): Promise<CommandResult> {
    const exitCode = await this.#exited;
    return {
      success: exitCode === 0,
      exitCode,
      stdout: this.stdout,
      stderr: this.stderr,
      executionTimeMs: Date.now() - this.#startedAt,
      ...(this.#timedOut ? { timedOut: true, killed: true } : {}),
    };
  }

  async kill(): Promise<boolean> {
    if (this.#exitCode !== undefined) return false;
    try {
      const r = await this.endpoint.json<{ killed: boolean }>(`/v1/processes/${this.ref}/kill`, {
        json: { signal: 'SIGKILL' },
      });
      return r.killed;
    } catch (e) {
      if ((e instanceof SandboxdError && e.status === 404) || e instanceof MicrovmGoneError) return false;
      throw e;
    }
  }

  async sendStdin(data: string): Promise<void> {
    if (this.#exitCode !== undefined)
      throw new Error(`Process ${this.pid} has already exited with code ${this.#exitCode}`);
    if (this.stdinMode === 'ignore') throw new Error(`Process ${this.pid} was not started with stdin support`);
    await this.endpoint.json(`/v1/processes/${this.ref}/stdin`, { json: { data } });
  }

  override async closeStdin(): Promise<void> {
    if (this.#exitCode !== undefined) return;
    await this.endpoint.json(`/v1/processes/${this.ref}/stdin/close`, { json: {} });
  }

  /**
   * Stop reading (the handle is released); the process itself is left alone. Nothing will learn its exit now, so the
   * base class is told the handle is done with, and drops the run's abort listener.
   */
  detach(): void {
    this.#stopped = true;
    this.#notifyExited();
    // wait() settles now, with the exit code sandboxd reported if any (-1 if none), not when a poll in flight returns.
    this.#reportExit(this.#reported ?? -1);
    this.#paused?.resume();
    this.#wake?.();
  }

  /** Stop polling until `resume()`: the sandbox was stopped, and nothing should call its VM or AWS meanwhile. */
  pause(): void {
    if (this.#paused || this.#stopped) return;
    let resume!: () => void;
    const promise = new Promise<void>(r => (resume = r));
    this.#paused = { promise, resume };
    this.#wake?.();
  }

  resume(): void {
    const p = this.#paused;
    this.#paused = undefined;
    p?.resume();
  }

  /** The VM was destroyed: the process went with it. */
  ended(note: string): void {
    if (this.#exitCode !== undefined) return;
    try {
      this.emitStderr(`\n[${note}]\n`);
    } catch {
      // A caller's onStderr that throws must not stop the VM's other handles ending, or the registry cleanup after them.
    }
    this.#stopped = true;
    this.#end(137);
    this.#paused?.resume();
    this.#wake?.();
  }
}

/** A command's time limit when neither the caller nor the sandbox gives one: 5 minutes, as Mastra's E2B provider. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 300_000;

export interface LambdaMicrovmProcessManagerOptions {
  env?: Record<string, string | undefined>;
  /** A command's time limit in ms when the caller gives none. Default {@link DEFAULT_COMMAND_TIMEOUT_MS}; 0 for none. */
  defaultTimeout?: number;
}

export class LambdaMicrovmProcessManager extends SandboxProcessManager<LambdaMicrovmSandbox> {
  readonly defaultTimeout: number;
  /**
   * The records this manager dismissed, by VM and sandboxd id (`vm/id`): core dismisses by pid, which the OS reuses and
   * another VM's sandboxd gives out again, so list() leaves out only these.
   */
  readonly #dismissed = new Set<string>();
  /** Handles a lookup made for a process sandboxd already reported done. */
  readonly #closed = new WeakSet<LambdaMicrovmProcessHandle>();
  /** The lookup under way for each pid. */
  readonly #lookups = new Map<string, Promise<ProcessHandle | undefined>>();

  constructor({ defaultTimeout = DEFAULT_COMMAND_TIMEOUT_MS, ...options }: LambdaMicrovmProcessManagerOptions = {}) {
    super(options);
    this.defaultTimeout = defaultTimeout;
  }

  override async spawn(command: string, options: SpawnProcessOptions = {}): Promise<ProcessHandle> {
    const env = Object.fromEntries(
      Object.entries({ ...this.env, ...options.env }).filter((e): e is [string, string] => typeof e[1] === 'string'),
    );
    // sandboxd ends the command, and everything it started, at its time limit (0: none).
    const timeoutMs = options.timeout ?? this.defaultTimeout;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new RangeError(`timeout must be a number of ms, 0 (no limit) or more; got ${timeoutMs}`);
    }
    // A VM that ended before the spawn reached it is replaced and the spawn sent once more (nothing ran yet). One that
    // may have reached the ended VM's sandboxd (cut mid-flight) is not sent to the new one: the command could run
    // twice. A repeat to the same VM is safe: sandboxd answers it from the first attempt (Endpoint.fetch).
    const { started, endpoint } = await this.sandbox.retryOnDead(
      async e => ({
        endpoint: e,
        started: await e.json<{ id: string; pid: string }>('/v1/processes', {
          json: {
            command,
            // `/` without a workingDirectory, where the filesystem resolves relative paths too.
            cwd: options.cwd ?? this.sandbox.workingDirectory ?? '/',
            env,
            stdin: options.stdinMode ?? 'pipe',
            timeoutMs,
          },
        }),
      }),
      { onceOnly: true },
    );
    const handle = new LambdaMicrovmProcessHandle(started.pid, started.id, endpoint, options.stdinMode, options);
    handle.command = options.originalInvocation
      ? [options.originalInvocation.command, ...options.originalInvocation.args].join(' ')
      : command;
    this._tracked.set(started.pid, handle);
    return handle;
  }

  override async list(): Promise<ProcessInfo[]> {
    const endpoint = await this.sandbox.endpoint();
    const vm = endpoint.target.microvmId;
    const listed = (await endpoint.json<SandboxdProcess[]>('/v1/processes')).filter(
      p => !this.#dismissed.has(`${vm}/${p.id}`),
    );
    // A pid core dismissed that another listed process now has: make it reachable by pid again.
    for (const p of listed) this._dismissed.delete(p.pid);
    return listed.map(({ pid, command, running, exitCode }) => ({
      pid,
      command,
      running,
      ...(exitCode !== undefined ? { exitCode } : {}),
    }));
  }

  override async get(pid: string, options?: { release?: boolean }): Promise<ProcessHandle | undefined> {
    // Lookups of one pid at once share one: each gets the same handle, though the first to return dismisses it.
    let lookup = this.#lookups.get(pid);
    if (!lookup) {
      lookup = this.#lookup(pid).finally(() => this.#lookups.delete(pid));
      this.#lookups.set(pid, lookup);
    }
    const handle = await lookup;
    if (!(handle instanceof LambdaMicrovmProcessHandle) || options?.release === false) return handle;
    // Core's get() dismisses an exited process once it is read, by pid: kept here by record.
    if (handle.exitCode !== undefined) this.#dismissed.add(`${handle.endpoint.target.microvmId}/${handle.ref}`);
    // Done, but its output not read in time: dismissed once it is, as this read would have.
    else if (this.#closed.has(handle)) void handle.done.then(() => this.#dismiss(pid, handle));
    return handle;
  }

  async #lookup(pid: string): Promise<ProcessHandle | undefined> {
    const handle = await this.#find(pid);
    // One sandboxd reported done comes back with its output and exit code read, as from the manager that spawned it, so
    // the get() that reads it dismisses it.
    if (handle instanceof LambdaMicrovmProcessHandle && this.#closed.has(handle))
      await handle.settled(lookupTiming.settleMs);
    return handle;
  }

  /** Dismiss a handle that was read after it ended, as core's get() does, unless the pid is someone else's by now. */
  #dismiss(pid: string, handle: LambdaMicrovmProcessHandle): void {
    this.#dismissed.add(`${handle.endpoint.target.microvmId}/${handle.ref}`);
    if (this._tracked.get(pid) !== handle) return;
    this._tracked.delete(pid);
    this._dismissed.add(pid);
  }

  async #find(pid: string): Promise<ProcessHandle | undefined> {
    const tracked = this._tracked.get(pid);
    // A handle on a VM since replaced (ended, 137) comes after a process with that pid in the VM in use now. Core's
    // get() starts a stopped sandbox before this runs (resuming its VM), so a handle found here is on the VM in use.
    const now = this.sandbox.microvmId;
    const stale =
      tracked instanceof LambdaMicrovmProcessHandle && now !== undefined && tracked.endpoint.target.microvmId !== now;
    if (tracked && !stale) return tracked;
    if (!/^\d+$/.test(pid)) return tracked;
    const endpoint = await this.sandbox.endpoint();
    // The OS may have given a pid to more than one process the VM still knows: the running one, else the latest.
    const vm = endpoint.target.microvmId;
    const known = (await endpoint.json<SandboxdProcess[]>('/v1/processes'))
      .filter(p => p.pid === pid && !this.#dismissed.has(`${vm}/${p.id}`))
      .sort((a, b) => Number(b.running) - Number(a.running) || Number(b.id) - Number(a.id))[0];
    if (!known) return tracked;
    // Another get() (or a spawn) may have installed a handle for this pid while this one listed: use it, rather than
    // start a second reader that pauseReaders() and release() would never reach, or replace a live one.
    const current = this._tracked.get(pid);
    if (
      current instanceof LambdaMicrovmProcessHandle &&
      current !== tracked &&
      current.endpoint.target.microvmId === endpoint.target.microvmId
    ) {
      return current;
    }
    const handle = new LambdaMicrovmProcessHandle(pid, known.id, endpoint, undefined);
    handle.command = known.command;
    this._tracked.set(pid, handle);
    if (known.running === false) this.#closed.add(handle);
    return handle;
  }

  override release(pid: string): void {
    const handle = this._tracked.get(pid);
    super.release(pid);
    if (handle instanceof LambdaMicrovmProcessHandle) {
      this.#dismissed.add(`${handle.endpoint.target.microvmId}/${handle.ref}`);
      handle.detach();
      // sandboxd forgets it now, or at its end if it still runs: nobody reads it again.
      void handle.endpoint.fetch(`/v1/processes/${handle.ref}`, { method: 'DELETE', resume: false }).catch(() => {});
    }
  }

  /** Pause every reader (the sandbox is stopping), or let them read on (it started again). */
  pauseReaders(): void {
    for (const h of this._tracked.values()) if (h instanceof LambdaMicrovmProcessHandle) h.pause();
  }

  resumeReaders(): void {
    for (const h of this._tracked.values()) if (h instanceof LambdaMicrovmProcessHandle) h.resume();
  }

  /** The VM `microvmId` was terminated: its processes' handles end (137 unless sandboxd reported an exit) and stop calling it. */
  vmEnded(microvmId: string, note: string): void {
    for (const h of this._tracked.values()) {
      if (h instanceof LambdaMicrovmProcessHandle && h.endpoint.target.microvmId === microvmId) h.ended(note);
    }
  }
}
