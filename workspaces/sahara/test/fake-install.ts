// A fake Sahara install for the unit tests. It records every call, plays
// commands from a script, keeps each sandbox's files in a directory of its
// own, pauses and resumes sandboxes, and takes snapshots. A call to a paused
// sandbox resumes it and is held as an install holds it, and one held longer
// than the fake client's patience fails as a call with no answer does.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cp, lstat, readdir, readFile, readlink, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

import { ApiError, TransportError } from '@sahara-sh/client';
import type {
  Command,
  CommandState,
  Commands,
  Create,
  Created,
  FileDeleted,
  FileEntry,
  FileKind,
  FileList,
  InputWritten,
  MountRequest,
  Mounted,
  OutputStream,
  Recorded,
  RunCommand,
  Sandbox,
  SignalName,
  Snapshot,
} from '@sahara-sh/client';

import { SaharaSandbox } from '../src/sandbox';
import type { SaharaSandboxOptions } from '../src/sandbox';
import type { SaharaClient, SaharaOutputRead } from '../src/sandbox/client';

/** How a fake command behaves once started. */
export type Script = (command: FakeCommand, install: FakeInstall) => void;

export function apiError(kind: ApiError['kind'], reason: string = kind, retryAfterMs: number | null = null): ApiError {
  return new ApiError({ kind, reason, message: reason, retry_after_ms: retryAfterMs });
}

/** Something to wait on that a change wakes. */
class Changes {
  readonly #waiters = new Set<() => void>();

  changed(): void {
    for (const waiter of [...this.#waiters]) {
      waiter();
    }
  }

  next(): Promise<void> {
    return new Promise(resolve => {
      const once = (): void => {
        this.#waiters.delete(once);
        resolve();
      };
      this.#waiters.add(once);
    });
  }
}

export class FakeCommand {
  readonly stdout: Uint8Array[] = [];
  readonly stderr: Uint8Array[] = [];
  state: CommandState = 'running';
  exitCode: number | null = null;
  signal: number | null = null;
  failure: string | null = null;
  stdin = '';
  stdinClosed: boolean;
  readonly changes = new Changes();
  /** What stops a real process the command runs, if it runs one. */
  stop: (() => void) | undefined;

  readonly sandbox: string;
  readonly id: string;
  readonly run: RunCommand;

  constructor(sandbox: string, id: string, run: RunCommand) {
    this.sandbox = sandbox;
    this.id = id;
    this.run = run;
    this.stdinClosed = run.stdin === false;
  }

  write(stream: OutputStream, text: string | Uint8Array): void {
    (stream === 'stdout' ? this.stdout : this.stderr).push(
      typeof text === 'string' ? new TextEncoder().encode(text) : text,
    );
    this.changes.changed();
  }

  end(state: CommandState, how: { exitCode?: number; signal?: number; failure?: string } = {}): void {
    if (this.state !== 'running') {
      return;
    }
    this.state = state;
    this.exitCode = how.exitCode ?? null;
    this.signal = how.signal ?? null;
    this.failure = how.failure ?? null;
    this.changes.changed();
  }

  /** The same command as a fork of a snapshot holds it: running on in `sandbox`, with the output it had. */
  carry(sandbox: string): FakeCommand {
    const copy = new FakeCommand(sandbox, this.id, this.run);
    copy.stdout.push(...this.stdout);
    copy.stderr.push(...this.stderr);
    copy.stdin = this.stdin;
    copy.stdinClosed = this.stdinClosed;
    return copy;
  }

  view(boot: number): Command {
    const size = (parts: Uint8Array[]): { length: number; kept_from: number } => ({
      length: parts.reduce((n, p) => n + p.length, 0),
      kept_from: 0,
    });
    return {
      id: this.id,
      state: this.state,
      exit_code: this.exitCode,
      signal: this.signal,
      failure: this.failure,
      boot: this.run.boot,
      sandbox_boot: boot,
      started_ms: 0,
      ended_ms: this.state === 'running' ? null : 1,
      stdout: size(this.stdout),
      stderr: size(this.stderr),
      stdin_written: Buffer.byteLength(this.stdin),
      stdin_closed: this.stdinClosed,
      lingering_processes: null,
    };
  }
}

/**
 * The default script: `echo`, `exit N`, `true` and the `mkdir -p` that makes
 * a working directory end at once; anything else runs until it is signalled.
 */
export const shellish: Script = command => {
  const line = command.run.shell ?? '';
  if (line.startsWith("mkdir -p -- '")) {
    command.end('exited', { exitCode: 0 });
    return;
  }
  const echo = /^echo (.*)$/.exec(line);
  const exit = /^exit (\d+)$/.exec(line);
  if (echo !== null) {
    command.write('stdout', `${echo[1]}\n`);
    command.end('exited', { exitCode: 0 });
  } else if (exit !== null) {
    command.end('exited', { exitCode: Number(exit[1]) });
  } else if (line === 'true') {
    command.end('exited', { exitCode: 0 });
  }
};

/**
 * A script that runs the line in a real shell, in the sandbox's directory:
 * every quoted absolute path is taken inside it. The adapter quotes every
 * path it puts in a line.
 */
export const realShell: Script = (command, install) => {
  const root = install.rootOf(command.sandbox);
  // The root goes inside a single-quoted argument: its own quotes are escaped.
  const line = (command.run.shell ?? '').replaceAll("'/", `'${root.replaceAll("'", `'\\''`)}/`);
  const child = spawn('sh', ['-c', line], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (data: Buffer) => command.write('stdout', new Uint8Array(data)));
  child.stderr.on('data', (data: Buffer) => command.write('stderr', new Uint8Array(data)));
  child.on('close', code => command.end('exited', { exitCode: code ?? 255 }));
};

interface FakeSnapshot {
  record: Snapshot;
  root: string;
  /** The commands that were running when it was taken, which a fork that goes on runs on. */
  running: FakeCommand[];
}

/** An install held in memory and a directory, which the adapter reaches through `SaharaClient`. */
export class FakeInstall implements SaharaClient {
  readonly patienceMs: number;
  readonly sandboxesById = new Map<string, Sandbox>();
  readonly commandsById = new Map<string, FakeCommand>();
  /** The commands that forks run on from a snapshot, by sandbox and command id. */
  readonly carried = new Map<string, FakeCommand>();
  readonly creates: Array<{ id: string; create: Create }> = [];
  readonly calls: string[] = [];
  readonly ports: Array<{ id: string; port: number; from?: string[] }> = [];
  readonly snapshotsById = new Map<string, FakeSnapshot>();
  /** The reads that were open when each pause was asked for. */
  readonly pauses: Array<{ id: string; readsOpen: number }> = [];
  script: Script = shellish;
  refuseCreate: ApiError | undefined;
  refusePort: ApiError | undefined;
  startPhase: Sandbox['phase'] = 'ready';
  /** How long a paused sandbox takes to resume. */
  resumeMs = 0;
  /** Cut the first read of each stream after this many chunks. */
  cutReadsAfter: number | undefined;
  readonly #cutters = new Set<() => void>();
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();

  /** Cut every read that is open now, as a gateway that is leaving does; reads opened again go on. */
  cutOpenReads(): void {
    const cutters = [...this.#cutters];
    this.#cutters.clear();
    for (const cut of cutters) {
      cut();
    }
  }
  /** Whether a fork of a snapshot that holds memory fails to start. */
  forksFail = false;
  /** The mounts each sandbox's guest holds, by sandbox and path, as asked. */
  readonly mountsOf = new Map<string, Map<string, MountRequest>>();
  /** What the next mount is refused with. */
  refuseMount: ApiError | undefined;
  readonly #dir = mkdtempSync(join(tmpdir(), 'sahara-mastra-fake-'));
  readonly #roots = new Map<string, string>();
  readonly #reads = new Map<string, number>();
  readonly #cut = new Set<string>();
  #counter = 0;

  constructor(options: { patienceMs?: number } = {}) {
    this.patienceMs = options.patienceMs ?? 1_000;
  }

  /** Remove what the install wrote. */
  dispose(): void {
    for (const timer of this.#timers) {
      clearTimeout(timer);
    }
    this.#timers.clear();
    rmSync(this.#dir, { recursive: true, force: true });
  }

  /** The directory a sandbox's disk is held in. */
  rootOf(id: string): string {
    const root = this.#roots.get(id);
    if (root === undefined) {
      throw apiError('not_found', 'unknown_sandbox');
    }
    return root;
  }

  /** How many reads of output are open on a sandbox. */
  readsOpen(id: string): number {
    return this.#reads.get(id) ?? 0;
  }

  count(prefix: string): number {
    return this.calls.filter(call => call.startsWith(prefix)).length;
  }

  sandboxId(): string {
    this.#counter += 1;
    return `sb_fake${String(this.#counter).padStart(16, '0')}`;
  }

  async sandbox(id: string, options: { readyWithinMs?: number } = {}): Promise<Sandbox> {
    this.calls.push(`sandbox ${id}`);
    const until = Date.now() + (options.readyWithinMs ?? 0);
    for (;;) {
      const sandbox = this.sandboxesById.get(id);
      if (sandbox === undefined) {
        throw apiError('not_found', 'unknown_sandbox');
      }
      const waits = sandbox.phase === 'pending' || sandbox.phase === 'starting';
      if (options.readyWithinMs === undefined || !waits || Date.now() >= until) {
        return structuredClone(sandbox);
      }
      await sleep(Math.min(5, Math.max(0, until - Date.now())));
    }
  }

  async *sandboxes(select: { labels?: Record<string, string> } = {}): AsyncGenerator<Sandbox> {
    this.calls.push(`sandboxes ${JSON.stringify(select.labels ?? {})}`);
    for (const sandbox of this.sandboxesById.values()) {
      if (Object.entries(select.labels ?? {}).every(([key, value]) => sandbox.labels[key] === value)) {
        yield structuredClone(sandbox);
      }
    }
  }

  async create(id: string, create: Create = {}): Promise<Created> {
    this.calls.push(`create ${id}`);
    if (this.refuseCreate !== undefined) {
      throw this.refuseCreate;
    }
    this.creates.push({ id, create });
    const root = join(this.#dir, id);
    mkdirSync(root);
    let phase = this.startPhase;
    let summary: string | undefined;
    if (typeof create.snapshot === 'string') {
      const snapshot = this.snapshotsById.get(create.snapshot);
      if (snapshot === undefined || snapshot.record.state !== 'ready') {
        throw apiError('not_ready');
      }
      await cp(snapshot.root, root, { recursive: true });
      if (create.go_on === true && this.forksFail) {
        phase = 'closed';
        summary = "closed: its host could not have the snapshot's memory";
      } else if (create.go_on === true) {
        for (const command of snapshot.running) {
          this.carried.set(`${id}/${command.id}`, command.carry(id));
        }
      }
    }
    if (phase === 'closed' && summary === undefined) {
      summary = 'closed because its host could not start it';
    }
    this.#roots.set(id, root);
    const sandbox: Sandbox = {
      id,
      phase,
      host: 'h_fake',
      boot: 1,
      labels: { ...create.labels },
      deadline_ms: create.ttl_ms === undefined || create.ttl_ms === null ? null : Date.now() + create.ttl_ms,
      idle_timeout_ms: create.idle_timeout_ms ?? null,
      pause_after_ms: create.pause_after_ms ?? null,
      position: 1,
      ...(summary !== undefined && { diagnosis: { cause: 'start_failed', summary } }),
    };
    this.sandboxesById.set(id, sandbox);
    return { position: 1, changed: true, sandbox: structuredClone(sandbox) };
  }

  /** An error the next close() throws, once. */
  refuseClose: ApiError | undefined;

  async close(id: string): Promise<unknown> {
    this.calls.push(`close ${id}`);
    if (this.refuseClose !== undefined) {
      const error = this.refuseClose;
      this.refuseClose = undefined;
      throw error;
    }
    const sandbox = this.sandboxesById.get(id);
    if (sandbox === undefined) {
      throw apiError('not_found', 'unknown_sandbox');
    }
    sandbox.phase = 'closed';
    for (const command of [...this.commandsById.values(), ...this.carried.values()]) {
      if (command.sandbox === id) {
        command.stop?.();
        command.end('lost');
      }
    }
    return { position: 2, changed: true };
  }

  async pause(id: string): Promise<Recorded> {
    this.calls.push(`pause ${id}`);
    const sandbox = this.sandboxesById.get(id);
    if (sandbox === undefined) {
      throw apiError('not_found', 'unknown_sandbox');
    }
    if (sandbox.phase === 'closing' || sandbox.phase === 'closed') {
      throw apiError('rejected');
    }
    this.pauses.push({ id, readsOpen: this.readsOpen(id) });
    const changed = sandbox.phase !== 'paused';
    sandbox.phase = 'paused';
    return { position: 3, changed };
  }

  async heartbeat(id: string): Promise<unknown> {
    this.calls.push(`heartbeat ${id}`);
    return {};
  }

  async startCommand(sandbox: string, command: string, run: RunCommand): Promise<Command> {
    const found = await this.#guest(sandbox, `start ${command}`);
    const existing = this.commandsById.get(command);
    if (existing !== undefined) {
      return existing.view(found.boot);
    }
    const started = new FakeCommand(sandbox, command, run);
    this.commandsById.set(command, started);
    this.script(started, this);
    return started.view(found.boot);
  }

  async command(sandbox: string, command: string): Promise<Command> {
    await this.#guest(sandbox, `command ${command}`);
    return this.#command(sandbox, command).view(1);
  }

  async commands(sandbox: string): Promise<Commands> {
    await this.#guest(sandbox, 'commands');
    const commands = [...this.commandsById.values(), ...this.carried.values()]
      .filter(command => command.sandbox === sandbox)
      .reverse();
    return { boot: 1, commands: commands.map(command => command.view(1)) };
  }

  async wait(sandbox: string, command: string, withinMs: number): Promise<Command> {
    await this.#guest(sandbox, `wait ${command}`);
    const found = this.#command(sandbox, command);
    const until = Date.now() + withinMs;
    while (found.state === 'running' && Date.now() < until) {
      await Promise.race([found.changes.next(), sleep(Math.max(0, until - Date.now()))]);
    }
    return found.view(1);
  }

  async output(
    sandbox: string,
    command: string,
    stream: OutputStream,
    options: { offset?: number } = {},
  ): Promise<SaharaOutputRead> {
    await this.#guest(sandbox, `output ${command} ${stream} ${options.offset ?? 0}`);
    const found = this.#command(sandbox, command);
    const parts = stream === 'stdout' ? found.stdout : found.stderr;
    const key = `${command}/${stream}`;
    const cutAfter = this.cutReadsAfter !== undefined && !this.#cut.has(key) ? this.cutReadsAfter : undefined;
    if (cutAfter !== undefined) {
      this.#cut.add(key);
    }
    const reads = this.#reads;
    reads.set(sandbox, (reads.get(sandbox) ?? 0) + 1);
    let open = true;
    let isCut = false;
    const cancelled = new Changes();
    const onCut = (): void => {
      isCut = true;
      cancelled.changed();
    };
    this.#cutters.add(onCut);
    const close = (): void => {
      if (open) {
        open = false;
        reads.set(sandbox, (reads.get(sandbox) ?? 1) - 1);
        this.#cutters.delete(onCut);
      }
    };
    let at = options.offset ?? 0;
    let given = 0;
    let isCancelled = false;
    const read: SaharaOutputRead = {
      at,
      ended: undefined,
      async next() {
        for (;;) {
          if (isCancelled || isCut) {
            close();
            throw new TransportError(`the read was cut at offset ${at}`);
          }
          const all = Buffer.concat(parts);
          if (at < all.length) {
            if (cutAfter !== undefined && given >= cutAfter) {
              close();
              throw new TransportError('the read was cut');
            }
            const next = pieceAt(parts, at);
            at += next.length;
            given += 1;
            read.at = at;
            return next;
          }
          if (found.state !== 'running') {
            read.ended = { complete: true };
            close();
            return undefined;
          }
          await Promise.race([found.changes.next(), cancelled.next()]);
        }
      },
      async cancel() {
        isCancelled = true;
        close();
        cancelled.changed();
      },
    };
    return read;
  }

  async signal(sandbox: string, command: string, signal: SignalName): Promise<Command> {
    await this.#guest(sandbox, `signal ${command} ${signal}`);
    const found = this.#command(sandbox, command);
    if (found.state === 'running') {
      found.stop?.();
      found.end('signalled', { signal: 9 });
    }
    return found.view(1);
  }

  async input(
    sandbox: string,
    command: string,
    offset: number,
    data: Uint8Array,
    close: boolean,
  ): Promise<InputWritten> {
    await this.#guest(sandbox, `input ${command} ${offset}`);
    const found = this.#command(sandbox, command);
    if (found.state !== 'running') {
      throw apiError('rejected');
    }
    if (offset !== Buffer.byteLength(found.stdin)) {
      throw apiError('conflict');
    }
    found.stdin += new TextDecoder().decode(data);
    if (close) {
      found.stdinClosed = true;
    }
    found.changes.changed();
    return { boot: 1, written: Buffer.byteLength(found.stdin), closed: found.stdinClosed };
  }

  async readFile(sandbox: string, path: string): Promise<Uint8Array> {
    await this.#guest(sandbox, `read ${path}`);
    const at = this.#path(sandbox, path);
    try {
      return new Uint8Array(await readFile(at));
    } catch (error) {
      throw ioError(error);
    }
  }

  async writeFile(
    sandbox: string,
    path: string,
    bytes: Uint8Array,
    options: { mode?: number; replaces?: string } = {},
  ): Promise<unknown> {
    await this.#guest(sandbox, `write ${path}${options.mode === undefined ? '' : ` ${options.mode.toString(8)}`}`);
    const at = this.#path(sandbox, path);
    // The check and the write are one step, as the guest's rename makes them.
    try {
      if (options.replaces !== undefined) {
        const now = existsSync(at) ? readFileSync(at) : undefined;
        if (now === undefined || createHash('sha256').update(now).digest('hex') !== options.replaces) {
          throw apiError('conflict');
        }
      }
      writeFileSync(at, bytes, options.mode === undefined ? {} : { mode: options.mode });
    } catch (error) {
      throw error instanceof ApiError ? error : ioError(error);
    }
    return {};
  }

  async listFiles(
    sandbox: string,
    path: string,
    options: { depth?: number; limit?: number; cursor?: string } = {},
  ): Promise<FileList> {
    await this.#guest(sandbox, `list ${path} ${options.depth ?? 1}`);
    const at = this.#path(sandbox, path);
    let top;
    try {
      top = await stat(at);
    } catch (error) {
      throw ioError(error);
    }
    const entries: FileEntry[] = [];
    const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
      if (depth <= 0) {
        return;
      }
      for (const name of (await readdir(dir)).sort()) {
        const full = join(dir, name);
        const info = await lstat(full);
        const kind: FileKind = info.isSymbolicLink()
          ? 'symlink'
          : info.isDirectory()
            ? 'directory'
            : info.isFile()
              ? 'file'
              : 'other';
        entries.push({
          name: prefix === '' ? name : `${prefix}/${name}`,
          kind,
          size: info.size,
          mode: info.mode & 0o7777,
          modified_ms: Math.floor(info.mtimeMs),
          ...(kind === 'symlink' && { target: await readlink(full) }),
        });
        if (kind === 'directory') {
          await walk(full, prefix === '' ? name : `${prefix}/${name}`, depth - 1);
        }
      }
    };
    if (top.isDirectory()) {
      await walk(at, '', options.depth ?? 1);
    }
    // Pages of two, so that a listing that follows its cursor is tested.
    const from = options.cursor === undefined ? 0 : Number(options.cursor);
    const page = entries.slice(from, from + 2);
    return {
      path,
      boot: 1,
      kind: top.isDirectory() ? 'directory' : top.isFile() ? 'file' : 'other',
      size: top.size,
      mode: top.mode & 0o7777,
      modified_ms: Math.floor(top.mtimeMs),
      entries: page,
      cursor: from + 2 < entries.length ? String(from + 2) : null,
    };
  }

  async deleteFile(sandbox: string, path: string, options: { recursive?: boolean } = {}): Promise<FileDeleted> {
    await this.#guest(sandbox, `delete ${path}${options.recursive === true ? ' recursive' : ''}`);
    // The guest refuses to delete what it serves from.
    if (posix.normalize(path) === '/') {
      throw apiError('invalid_request');
    }
    const at = this.#path(sandbox, path);
    const info = await lstat(at).catch(() => undefined);
    if (info === undefined) {
      return { path, boot: 1, removed: false };
    }
    if (info.isDirectory() && options.recursive !== true && (await readdir(at)).length > 0) {
      throw apiError('conflict');
    }
    await rm(at, { recursive: true });
    return { path, boot: 1, removed: true };
  }

  async mount(sandbox: string, mount: MountRequest): Promise<Mounted> {
    await this.#guest(sandbox, `mount ${mount.path}`);
    const refused = this.refuseMount;
    this.refuseMount = undefined;
    if (refused !== undefined) {
      throw refused;
    }
    const held = this.mountsOf.get(sandbox) ?? new Map<string, MountRequest>();
    const before = held.get(mount.path);
    if (before !== undefined && JSON.stringify(before) !== JSON.stringify(mount)) {
      throw apiError('conflict');
    }
    held.set(mount.path, mount);
    this.mountsOf.set(sandbox, held);
    const [kind, source] =
      's3' in mount.source ? (['s3', mount.source.s3] as const) : (['gcs', mount.source.gcs] as const);
    return {
      path: mount.path,
      boot: 1,
      kind,
      bucket: source.bucket,
      ...(source.prefix !== undefined && { prefix: source.prefix }),
      read_only: mount.read_only ?? false,
    };
  }

  async unmount(sandbox: string, path: string): Promise<unknown> {
    await this.#guest(sandbox, `unmount ${path}`);
    const removed = this.mountsOf.get(sandbox)?.delete(path) ?? false;
    return { path, boot: 1, removed };
  }

  async openPort(id: string, port: number, options: { from?: string[] } = {}): Promise<{ url: string }> {
    this.calls.push(`port ${id} ${port}`);
    if (this.refusePort !== undefined) {
      throw this.refusePort;
    }
    this.ports.push({ id, port, ...options });
    return { url: `https://${port}-${id.replaceAll('_', '-')}.example.com` };
  }

  async takeSnapshot(sandbox: string, id: string, options: { labels?: Record<string, string> } = {}): Promise<unknown> {
    this.calls.push(`snapshot ${sandbox} ${id}`);
    const found = this.sandboxesById.get(sandbox);
    if (found === undefined) {
      throw apiError('not_found', 'unknown_sandbox');
    }
    const full = id.replace(/^sn_/, 'sn_fake_');
    if (!this.snapshotsById.has(full)) {
      const root = join(this.#dir, full);
      await cp(this.rootOf(sandbox), root, { recursive: true });
      const running = found.phase === 'ready' || found.phase === 'paused';
      const commands = [...this.commandsById.values(), ...this.carried.values()].filter(
        command => command.sandbox === sandbox && command.state === 'running',
      );
      this.snapshotsById.set(full, {
        root,
        record: { id: full, sandbox, labels: { ...options.labels }, state: 'ready', memory: running, position: 4 },
        running: running ? commands.map(command => command.carry(sandbox)) : [],
      });
    }
    return { position: 4, changed: true };
  }

  async snapshot(id: string): Promise<Snapshot> {
    const found = this.snapshotsById.get(id.replace(/^sn_(?!fake_)/, 'sn_fake_'));
    if (found === undefined) {
      throw apiError('not_found');
    }
    return structuredClone(found.record);
  }

  async *snapshots(select: { labels?: Record<string, string> } = {}): AsyncGenerator<Snapshot> {
    for (const { record } of this.snapshotsById.values()) {
      if (Object.entries(select.labels ?? {}).every(([key, value]) => record.labels?.[key] === value)) {
        yield structuredClone(record);
      }
    }
  }

  async deleteSnapshot(id: string): Promise<unknown> {
    this.calls.push(`delete-snapshot ${id}`);
    this.snapshotsById.delete(id);
    return { position: 5, changed: true };
  }

  /**
   * A call to a sandbox's guest. One to a paused sandbox resumes it, and is
   * held until it runs: past the client's patience, it fails as a call with
   * no answer, and the resume goes on.
   */
  async #guest(id: string, call: string): Promise<Sandbox> {
    this.calls.push(call);
    const sandbox = this.sandboxesById.get(id);
    if (sandbox === undefined) {
      throw apiError('not_found', 'unknown_sandbox');
    }
    if (sandbox.phase === 'closed' || sandbox.phase === 'closing') {
      throw apiError('rejected');
    }
    if (sandbox.phase === 'paused') {
      this.calls.push(`resume ${id}`);
      sandbox.phase = 'pending';
      const timer = setTimeout(() => {
        this.#timers.delete(timer);
        if (sandbox.phase === 'pending') {
          sandbox.phase = 'ready';
        }
      }, this.resumeMs);
      this.#timers.add(timer);
    }
    // Patience 0 is no bound, as the client's contract says.
    const until = this.patienceMs > 0 ? Date.now() + this.patienceMs : Infinity;
    while (sandbox.phase === 'pending' || sandbox.phase === 'starting') {
      if (Date.now() >= until) {
        throw new TransportError(`the install did not answer within ${this.patienceMs} ms`);
      }
      await sleep(2);
    }
    // Closed while it was resuming: the call is refused, as one to a closed sandbox is.
    if (sandbox.phase === 'closed' || sandbox.phase === 'closing') {
      throw apiError('rejected');
    }
    return sandbox;
  }

  #command(sandbox: string, command: string): FakeCommand {
    const found = this.carried.get(`${sandbox}/${command}`) ?? this.commandsById.get(command);
    if (found === undefined || found.sandbox !== sandbox) {
      throw apiError('not_found');
    }
    return found;
  }

  #path(sandbox: string, path: string): string {
    if (!path.startsWith('/')) {
      throw apiError('invalid_request');
    }
    return join(this.rootOf(sandbox), posix.normalize(path));
  }
}

/** An error of the file system, as the guest answers it. */
function ioError(error: unknown): Error {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return apiError('not_found');
  }
  if (code === 'EISDIR') {
    return apiError('invalid_request');
  }
  return error instanceof Error ? error : new Error(String(error));
}

/** The part from `at` to the end of the part that holds it. */
function pieceAt(parts: Uint8Array[], at: number): Uint8Array {
  let start = 0;
  for (const part of parts) {
    if (at < start + part.length) {
      return part.subarray(at - start);
    }
    start += part.length;
  }
  return new Uint8Array();
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** A sandbox on the fake install, with the logical id `project-1` unless told otherwise. */
export function sandboxOn(install: FakeInstall, options: SaharaSandboxOptions = {}): SaharaSandbox {
  return new SaharaSandbox({ id: 'project-1', client: install, ...options });
}

/** Wait until `check` holds, for at most a second. */
export async function eventually(check: () => boolean): Promise<void> {
  const until = Date.now() + 1_000;
  while (!check()) {
    if (Date.now() >= until) {
      throw new Error('it never came to hold');
    }
    await sleep(2);
  }
}

/** Run a line in a real shell, for what a test checks on the disk. */
export function shell(line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('sh', ['-c', line], (error, stdout) => (error === null ? resolve(stdout) : reject(error)));
  });
}
