// The commands of a Sahara sandbox as Mastra processes. Each spawn starts one
// command in the sandbox's guest, under an id the adapter chooses, and follows
// its standard output and standard error to the end.
//
// A command belongs to the guest, not to the caller: it runs on when the
// caller goes away, pauses while the sandbox is paused, and its output and
// its end are kept by the guest. A read that is cut is taken up again where
// it stopped, and a later process with the same sandbox id finds the command
// again by its id.
import { randomBytes } from 'node:crypto';

import { ProcessHandle, SandboxProcessManager } from '@mastra/core/workspace';
import type { CommandResult, ProcessInfo, SpawnProcessOptions } from '@mastra/core/workspace';
import { ids } from '@sahara-sh/client';
import type { Command, OutputStream } from '@sahara-sh/client';

import type { SaharaClient, SaharaOutputRead } from './client';
import { STEP_MS, answered, gate, refused, sleep } from './shared';
import type { Gate } from './shared';
import type { SaharaSandbox } from './index';

// How long a reopened read waits after a cut before it opens again, the first
// time; each cut in a row after it waits twice as long.
//
// Placeholder, paces: the client's own first repeat (`AGAIN_MS`), which
// nobody has measured.
const REREAD_PAUSE_MS = 200;

// Exit codes for ends that have no exit status of their own, as shells report
// them. Contract, shapes: the shell's conventions, which Mastra's callers read.
const EXIT_TIMED_OUT = 124;
const EXIT_NOT_STARTED = 127;
const EXIT_SIGNAL_BASE = 128;
const EXIT_LOST = 255;

/** What a handle needs of its sandbox. */
interface Guest {
  readonly client: SaharaClient;
  reach<T>(call: (sandboxId: string) => Promise<T>, sandboxId?: string): Promise<T>;
  ensureRunning(): Promise<void>;
}

/** A handle that the sandbox it ran in no longer holds, as when it was closed. */
class Abandoned extends Error {}

/** Where a handle starts to read and to write, and what it knows of the command. */
interface Start {
  pid: string;
  startTime: number;
  stdinOpen: boolean;
  stdinWritten: number;
  from: Record<OutputStream, number>;
  // Bytes before `from` that the guest discarded, and the handle never saw.
  skipped?: Record<OutputStream, number>;
  // Born paused: the sandbox is being stopped, so its reads wait for a start.
  paused?: boolean;
}

/** One command in a Sahara sandbox, as Mastra's process handle. */
class SaharaProcessHandle extends ProcessHandle {
  readonly pid: string;

  readonly #guest: Guest;
  readonly #sandboxId: string;
  readonly #startTime: number;
  readonly #stdinOpen: boolean;
  readonly #from: Record<OutputStream, number>;

  #exitCode: number | undefined;
  #ended: Command | undefined;
  // Set once a kill was sent; the command counts as killed once the signal is
  // answered, or its record says a signal ended it.
  #killSent = false;
  #killed = false;
  #stdinWritten: number;
  #stdinClosed = false;
  #stdinClosing: Promise<void> | undefined;
  // Output bytes the guest discarded before the handle read them.
  readonly #skipped: Record<OutputStream, number>;
  #stdinQueue: Promise<unknown> = Promise.resolve();
  // The reads that are open, which a pause cancels.
  readonly #reads = new Set<SaharaOutputRead>();
  // Set while the handle is paused: the reads wait for it to open.
  #paused: Gate | undefined;
  #abandoned: string | undefined;
  readonly #done: Promise<void>;

  constructor(guest: Guest, sandboxId: string, start: Start, options?: SpawnProcessOptions) {
    super(options);
    this.pid = start.pid;
    this.#guest = guest;
    this.#sandboxId = sandboxId;
    this.#startTime = start.startTime;
    this.#stdinOpen = start.stdinOpen;
    this.#stdinWritten = start.stdinWritten;
    this.#from = start.from;
    this.#skipped = { stdout: start.skipped?.stdout ?? 0, stderr: start.skipped?.stderr ?? 0 };
    if (start.paused === true) {
      this.#paused = gate();
    }
    this.#done = this.#follow();
  }

  get exitCode(): number | undefined {
    return this.#exitCode;
  }

  override get stdoutTruncated(): boolean {
    return super.stdoutTruncated || this.#skipped.stdout > 0;
  }

  override get stderrTruncated(): boolean {
    return super.stderrTruncated || this.#skipped.stderr > 0;
  }

  override get stdoutDroppedBytes(): number {
    return super.stdoutDroppedBytes + this.#skipped.stdout;
  }

  override get stderrDroppedBytes(): number {
    return super.stderrDroppedBytes + this.#skipped.stderr;
  }

  /** The Sahara sandbox the command runs in. */
  get sandboxId(): string {
    return this.#sandboxId;
  }

  /** Whether the handle no longer follows the command, until it is resumed. */
  get paused(): boolean {
    return this.#paused !== undefined;
  }

  /**
   * The command's end. While the sandbox is stopped the command is paused
   * with it, and the wait goes on until the sandbox is started again.
   */
  override async wait(): Promise<CommandResult> {
    await this.#done;
    const exitCode = this.#exitCode ?? EXIT_LOST;
    const timedOut = this.#ended?.state === 'timed_out';
    return {
      success: exitCode === 0 && !this.#killed,
      exitCode,
      stdout: this.stdout,
      stderr: this.stderr,
      executionTimeMs: Date.now() - this.#startTime,
      ...(this.#killed && { killed: true }),
      ...(timedOut && { timedOut: true }),
    };
  }

  /** Kill every process of the command. A stopped sandbox is started again to reach it. */
  async kill(): Promise<boolean> {
    if (this.#exitCode !== undefined) {
      return false;
    }
    await this.#running();
    this.#killSent = true;
    try {
      // SIGKILL to every process of the command. Sent again after an answer
      // was lost, it kills nothing more: the command is gone already.
      await this.#guest.reach(id => this.#guest.client.signal(id, this.pid, 'kill'), this.#sandboxId);
      this.#killed = true;
      return true;
    } catch (error) {
      // A command that ended before the signal reached it was not killed; one
      // that runs yet was not reached. Whether a signal that may have landed
      // killed it is settled by its record, when it ends.
      const command = await this.#guest
        .reach(id => this.#guest.client.command(id, this.pid), this.#sandboxId)
        .catch(() => undefined);
      if (command !== undefined && command.state !== 'running') {
        return command.state === 'signalled';
      }
      throw error;
    }
  }

  async sendStdin(data: string): Promise<void> {
    if (this.#exitCode !== undefined) {
      throw new Error(`Process ${this.pid} has exited; its standard input is closed`);
    }
    if (!this.#stdinOpen) {
      throw new Error(`Process ${this.pid} was started without standard input (stdinMode: 'ignore')`);
    }
    if (this.#stdinClosed || this.#stdinClosing !== undefined) {
      throw new Error(`Process ${this.pid} has had its standard input closed`);
    }
    await this.#running();
    await this.#writeStdin(new TextEncoder().encode(data), false);
  }

  /** Close the command's standard input. Callers at once share one close; a close that fails can be made again. */
  override closeStdin(): Promise<void> {
    if (this.#exitCode !== undefined || !this.#stdinOpen || this.#stdinClosed) {
      return Promise.resolve();
    }
    this.#stdinClosing ??= (async () => {
      try {
        await this.#running();
        await this.#writeStdin(new Uint8Array(0), true);
        this.#stdinClosed = true;
      } finally {
        this.#stdinClosing = undefined;
      }
    })();
    return this.#stdinClosing;
  }

  /** Stop following the command, and cancel the reads that are open: a read is a use that keeps the sandbox awake. */
  pause(): void {
    if (this.#exitCode !== undefined || this.#paused !== undefined) {
      return;
    }
    this.#paused = gate();
    for (const read of this.#reads) {
      void read.cancel();
    }
  }

  /** Follow the command again, in `sandboxId`; a handle of another sandbox is abandoned. */
  resume(sandboxId: string): void {
    if (sandboxId !== this.#sandboxId) {
      this.abandon('the sandbox it ran in is gone');
      return;
    }
    const paused = this.#paused;
    this.#paused = undefined;
    paused?.open();
  }

  /** Stop following the command for good: it ends here as one whose end was not seen. */
  abandon(why: string): void {
    if (this.#exitCode !== undefined) {
      return;
    }
    this.#stopReads(why);
  }

  #stopReads(why: string): void {
    this.#abandoned ??= why;
    for (const read of this.#reads) {
      void read.cancel();
    }
    const paused = this.#paused;
    this.#paused = undefined;
    paused?.open();
  }

  /** Start the sandbox again when it was stopped, for a call to the command. */
  async #running(): Promise<void> {
    if (this.#paused !== undefined) {
      await this.#guest.ensureRunning();
    }
  }

  /**
   * Writes go one after another: each is placed at the offset where the last
   * one ended, which is what makes a repeated write harmless.
   */
  #writeStdin(bytes: Uint8Array, close: boolean): Promise<void> {
    const write = this.#stdinQueue.then(async () => {
      const written = await this.#guest.reach(
        id => this.#guest.client.input(id, this.pid, this.#stdinWritten, bytes, close),
        this.#sandboxId,
      );
      this.#stdinWritten = written.written;
    });
    this.#stdinQueue = write.catch(() => undefined);
    return write;
  }

  /** Wait while the handle is paused; throw once it is abandoned. */
  async #unpaused(): Promise<void> {
    while (this.#paused !== undefined) {
      await this.#paused.opened;
    }
    if (this.#abandoned !== undefined) {
      throw new Abandoned(this.#abandoned);
    }
  }

  /** Read both streams to their end, then learn how the command ended. */
  async #follow(): Promise<void> {
    try {
      const drains = [
        this.#drain('stdout', text => this.emitStdout(text)),
        this.#drain('stderr', text => this.emitStderr(text)),
      ];
      try {
        await Promise.all(drains);
      } catch (error) {
        // The other read is stopped, and its end awaited, before the handle
        // settles: no read is left open once the caller has a result.
        this.#stopReads(error instanceof Error ? error.message : String(error));
        await Promise.allSettled(drains);
        throw error;
      }
      this.#settle(await this.#end());
    } catch (error) {
      this.#settleLost(error);
    }
  }

  /**
   * Read one stream from where the handle starts until the guest says the
   * command has ended and every byte was read. A read that is cut is opened
   * again where it stopped; bytes the guest no longer holds are skipped.
   *
   * Cuts in a row with no read that opened between them end the read once
   * they have gone on for the client's patience. Derived, ends: the client's
   * own patience. A read that opened was answered by the install, so the
   * cuts before it are over, even on a stream that has printed nothing,
   * such as the standard error of a quiet command whose reads a gateway that
   * is leaving cuts now and then. The pause before a read is opened again
   * doubles with each cut, and starts again once a read has stayed open for
   * longer than the pause.
   */
  async #drain(stream: OutputStream, emit: (text: string) => void): Promise<void> {
    const decoder = new TextDecoder();
    const client = this.#guest.client;
    let at = this.#from[stream];
    let cutAt: number | undefined;
    let pause = REREAD_PAUSE_MS;
    for (;;) {
      await this.#unpaused();
      let read: SaharaOutputRead | undefined;
      let opened = 0;
      try {
        read = await this.#guest.reach(
          id => client.output(id, this.pid, stream, { offset: at, follow: true }),
          this.#sandboxId,
        );
        this.#reads.add(read);
        opened = Date.now();
        cutAt = undefined;
        if (this.#paused !== undefined || this.#abandoned !== undefined) {
          await read.cancel();
          continue;
        }
        for (let bytes = await read.next(); bytes !== undefined; bytes = await read.next()) {
          at = read.at;
          cutAt = undefined;
          pause = REREAD_PAUSE_MS;
          const text = decoder.decode(bytes, { stream: true });
          if (text !== '') {
            emit(text);
          }
        }
        at = read.at;
        if (read.ended?.complete === true) {
          const rest = decoder.decode();
          if (rest !== '') {
            emit(rest);
          }
          return;
        }
      } catch (error) {
        at = read?.at ?? at;
        if (this.#paused !== undefined || this.#abandoned !== undefined) {
          continue;
        }
        if (refused(error, 'offset_not_held')) {
          // The guest no longer holds the bytes from here: they count as dropped.
          const keptFrom = (await this.#command())[stream].kept_from;
          if (keptFrom > at) {
            this.#skipped[stream] += keptFrom - at;
          }
          at = keptFrom;
          continue;
        }
        // An answer that says the command, or its sandbox, is gone ends the
        // read: how the command ended is learned from its record.
        if (answered(error, 'not_found') || answered(error, 'rejected') || answered(error, 'invalid_request')) {
          return;
        }
        cutAt ??= Date.now();
        const patience = client.patienceMs;
        if (patience > 0 && Date.now() - cutAt > patience) {
          throw error;
        }
      } finally {
        if (read !== undefined) {
          this.#reads.delete(read);
        }
      }
      if (read !== undefined && Date.now() - opened > pause) {
        pause = REREAD_PAUSE_MS;
      }
      await sleep(pause);
      pause *= 2;
    }
  }

  /** The command's record, as the guest has it now. */
  #command(): Promise<Command> {
    return this.#guest.reach(id => this.#guest.client.command(id, this.pid), this.#sandboxId);
  }

  /**
   * How the command ended. A read that ended whole says the command ended,
   * so its record says how; the guest is asked to wait only if it says it
   * runs yet.
   */
  async #end(): Promise<Command> {
    for (;;) {
      await this.#unpaused();
      const command = await this.#command();
      if (command.state !== 'running') {
        return command;
      }
      const waited = await this.#guest.reach(id => this.#guest.client.wait(id, this.pid, STEP_MS), this.#sandboxId);
      if (waited.state !== 'running') {
        return waited;
      }
    }
  }

  #settle(command: Command): void {
    this.#ended = command;
    if (this.#killSent && command.state === 'signalled') {
      this.#killed = true;
    }
    switch (command.state) {
      case 'exited':
        this.#exitCode = command.exit_code ?? EXIT_LOST;
        break;
      case 'signalled':
        this.#exitCode = EXIT_SIGNAL_BASE + (command.signal ?? 9);
        break;
      case 'timed_out':
        this.#exitCode = EXIT_TIMED_OUT;
        break;
      case 'failed':
        this.emitStderr(`${command.failure ?? 'the command could not be started'}\n`);
        this.#exitCode = EXIT_NOT_STARTED;
        break;
      default:
        // `lost`: the sandbox started again from its disk while the command
        // ran, and nothing says how far it got.
        this.emitStderr(
          `the command's end was not seen: the sandbox started again from its disk while it ran (${command.state})\n`,
        );
        this.#exitCode = EXIT_LOST;
    }
  }

  #settleLost(error: unknown): void {
    if (this.#exitCode !== undefined) {
      return;
    }
    const why = error instanceof Error ? error.message : String(error);
    this.emitStderr(`the command's end could not be read: ${why}\n`);
    this.#exitCode = this.#killed ? EXIT_SIGNAL_BASE + 9 : EXIT_LOST;
  }
}

/**
 * The process manager of a Sahara sandbox: one guest command per spawn.
 *
 * Besides the commands this instance started, `list()` names the commands
 * the guest still runs that another process started, such as an earlier one
 * with the same sandbox id, and `get()` takes one up by its id.
 */
export class SaharaProcessManager extends SandboxProcessManager<SaharaSandbox> {
  // Set while the sandbox is stopped: handles made then are born paused.
  #paused = false;
  // Spawns sent to the guest that have no handle yet, which stop() waits for.
  readonly #spawning = new Set<Promise<unknown>>();
  // Lookups of commands by id that are on their way, one per id.
  readonly #getting = new Map<string, Promise<ProcessHandle | undefined>>();

  override spawn(command: string, options: SpawnProcessOptions = {}): Promise<ProcessHandle> {
    const spawning = this.#spawn(command, options);
    const settled = spawning.catch(() => undefined);
    this.#spawning.add(settled);
    void settled.then(() => this.#spawning.delete(settled));
    return spawning;
  }

  /** Wait for the spawns already sent: their handles are made, paused when the sandbox is stopping. */
  async spawnsSettled(): Promise<void> {
    await Promise.all([...this.#spawning]);
  }

  #spawn(command: string, options: SpawnProcessOptions): Promise<ProcessHandle> {
    return this.sandbox.retryOnDead(async () => {
      const { client, sandboxId } = this.sandbox.connection();
      // The base spawn wrapper merged the sandbox's env into options.env.
      const env = Object.fromEntries(
        Object.entries(options.env ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined),
      );
      const cwd = options.cwd ?? this.sandbox.workingDirectory;
      const stdin = options.stdinMode !== 'ignore';
      // Made once: a start whose answer was lost is sent again as the same command.
      const pid = ids.unique(randomBytes(16));
      const startTime = Date.now();
      // The boot the command is started in: a start sent again after the
      // sandbox started again from its disk is refused, not run twice.
      const { boot } = await client.sandbox(sandboxId);
      await this.sandbox.reach(
        id =>
          client.startCommand(id, pid, {
            boot,
            shell: command,
            ...(Object.keys(env).length > 0 && { env }),
            ...(cwd !== undefined && { cwd }),
            ...(options.timeout !== undefined && options.timeout > 0 && { time_limit_ms: options.timeout }),
            stdin,
          }),
        sandboxId,
      );
      const handle = new SaharaProcessHandle(
        this.sandbox,
        sandboxId,
        { pid, startTime, stdinOpen: stdin, stdinWritten: 0, from: { stdout: 0, stderr: 0 }, paused: this.#paused },
        options,
      );
      this._tracked.set(pid, handle);
      return handle;
    });
  }

  override async list(): Promise<ProcessInfo[]> {
    const result: ProcessInfo[] = [];
    for (const [pid, handle] of this._tracked) {
      result.push({
        pid,
        ...(handle.command !== undefined && { command: handle.command }),
        running: handle.exitCode === undefined,
        ...(handle.exitCode !== undefined && { exitCode: handle.exitCode }),
      });
    }
    const { sandboxId } = this.sandbox.connection();
    const { commands } = await this.sandbox.reach(id => this.sandbox.client.commands(id), sandboxId);
    for (const command of commands) {
      if (command.state === 'running' && !this._tracked.has(command.id) && !this._dismissed.has(command.id)) {
        result.push({ pid: command.id, running: true });
      }
    }
    return result;
  }

  /** The handle for a command: one this instance follows, or one the guest holds, taken up by its id. */
  // The release option is applied by the base class's wrapper.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  override get(pid: string, options?: { release?: boolean }): Promise<ProcessHandle | undefined> {
    const tracked = this._tracked.get(pid);
    if (tracked !== undefined) {
      return Promise.resolve(tracked);
    }
    // Callers at once share one lookup, and so one handle; one that fails is not kept.
    let getting = this.#getting.get(pid);
    if (getting === undefined) {
      getting = this.#takeUp(pid).finally(() => this.#getting.delete(pid));
      this.#getting.set(pid, getting);
    }
    return getting;
  }

  async #takeUp(pid: string): Promise<ProcessHandle | undefined> {
    const { client, sandboxId } = this.sandbox.connection();
    let command: Command;
    try {
      command = await this.sandbox.reach(id => client.command(id, pid), sandboxId);
    } catch (error) {
      // An id that is not a command's, or one the guest holds no record of.
      if (answered(error, 'not_found') || answered(error, 'invalid_request')) {
        return undefined;
      }
      throw error;
    }
    const handle = new SaharaProcessHandle(this.sandbox, sandboxId, {
      pid,
      startTime: command.started_ms,
      stdinOpen: !command.stdin_closed,
      stdinWritten: command.stdin_written,
      from: { stdout: command.stdout.kept_from, stderr: command.stderr.kept_from },
      skipped: { stdout: command.stdout.kept_from, stderr: command.stderr.kept_from },
      paused: this.#paused,
    });
    this._tracked.set(pid, handle);
    // One that has ended is read to its end first, so that the handle says
    // how it ended and holds its output, as one this instance followed does.
    if (command.state !== 'running') {
      await handle.wait();
    }
    return handle;
  }

  /** Stop following every command, while the sandbox is paused. */
  pause(): void {
    this.#paused = true;
    for (const handle of this._tracked.values()) {
      (handle as SaharaProcessHandle).pause();
    }
  }

  /** Follow the commands of `sandboxId` again; those of another sandbox ended with it. */
  resume(sandboxId: string): void {
    this.#paused = false;
    for (const handle of this._tracked.values()) {
      (handle as SaharaProcessHandle).resume(sandboxId);
    }
  }

  /** Stop following every command for good. */
  abandon(why: string): void {
    for (const handle of this._tracked.values()) {
      (handle as SaharaProcessHandle).abandon(why);
    }
  }
}
