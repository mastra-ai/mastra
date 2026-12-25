// A Sahara sandbox as a Mastra workspace sandbox.
//
// A Sahara install runs each sandbox as a microVM with its own disk, network
// and processes. The adapter creates one through the install's API, runs
// commands in it, pauses it on `stop()` with its processes paused, resumes it on
// the next use, and reconnects to it by its logical id. `snapshot()` keeps the
// disk and the running processes as a checkpoint, from which a later sandbox
// goes on.
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';

import type { RequestContext } from '@mastra/core/request-context';
import type {
  FilesystemMountConfig,
  MastraSandboxOptions,
  MountManager,
  MountResult,
  ProviderStatus,
  WorkspaceFilesystem,
  SandboxCloneOptions,
  SandboxFileInput,
  SandboxInfo,
  SandboxNetworking,
  WriteFilesOptions,
} from '@mastra/core/workspace';
import {
  MastraSandbox,
  SandboxAbortError,
  SandboxError,
  SandboxNotReadyError,
  validateSandboxFileMode,
} from '@mastra/core/workspace';
import { ApiError, Client, TransportError, ids } from '@sahara-sh/client';
import type { Create, MountRequest, MountSource, Sandbox, Snapshot } from '@sahara-sh/client';

import type { SaharaClient } from './client';
import { SaharaFilesystem } from './filesystem';
import { SaharaProcessManager } from './process-manager';
import {
  CHECKPOINT_LABEL,
  SANDBOX_LABEL,
  STEP_MS,
  TAKEN_LABEL,
  againAfter,
  answered,
  keyOf,
  quote,
  sleep,
} from './shared';

const LOG_PREFIX = '[SaharaSandbox]';

/**
 * The phases in which a Sahara sandbox is gone. It can be used in any other,
 * one of a later build of the install too.
 */
const GONE: ReadonlySet<Sandbox['phase']> = new Set(['closing', 'closed']);

type InstructionsOption =
  | string
  | ((options: { defaultInstructions: string; requestContext?: RequestContext }) => string);

// How long a sandbox runs on with nobody using it before it is paused, when
// the caller names no time of its own.
//
// Placeholder, shapes: Mastra's other providers end or pause an idle sandbox
// after 5 to 15 minutes by default, and nobody has measured what suits
// Sahara's. When it is reached the sandbox is paused: its memory, disk and
// processes are kept, and the next call resumes it where it was.
export const DEFAULT_PAUSE_AFTER_MS = 10 * 60_000;

/** How a Sahara sandbox is made, found and kept. */
export interface SaharaSandboxOptions extends Omit<MastraSandboxOptions, 'processes'> {
  /**
   * The logical name of the sandbox. A sandbox started with the same id
   * reconnects to the Sahara sandbox made for it, while that one runs or is
   * paused, and starts from its checkpoint otherwise.
   */
  id?: string;
  /** The install's address, such as `https://sandboxes.example.com`. Falls back to `SAHARA_API`. */
  apiUrl?: string;
  /** An access token of the install. Falls back to `SAHARA_API_TOKEN`. */
  apiToken?: string;
  /** A client to use instead of making one. Sandboxes that share a client share its connections. */
  client?: SaharaClient;
  /**
   * The Sahara sandbox (`sb_…`) to attach to, such as one that
   * `sandboxId` named in an earlier process. When it is closed, the
   * sandbox is found by its id, or created.
   */
  sandboxId?: string;
  /** The base image, by name or `name@fingerprint`. Defaults to the install's own. A sandbox started from a checkpoint has its checkpoint's. */
  image?: string;
  /** Labels to put on the sandbox, besides the adapter's own. */
  labels?: Record<string, string>;
  /** Close the sandbox this long after it is created, whatever it is doing. */
  ttlMs?: number;
  /**
   * Pause the sandbox after this long with no command, file call, open port or
   * network traffic, as `stop()` does at once. A paused sandbox keeps its
   * memory, its disk and its processes, paused, and uses no host; the next
   * call resumes it where it was. A command whose output the adapter follows is
   * a use, and so is traffic to a port's web address.
   *
   * Defaults to 10 minutes (`DEFAULT_PAUSE_AFTER_MS`), so that a sandbox whose
   * program ended without `stop()` does not hold a host for ever, and the
   * install's own idle timeout, which closes a sandbox and deletes its disk,
   * never applies. `null`: the sandbox is never paused for being idle, only
   * by `stop()`; an install that sets an idle timeout for every sandbox then
   * closes it once it goes that long without a heartbeat, which the adapter
   * sends while it holds the sandbox running.
   */
  pauseAfterMs?: number | null;
  /**
   * What `start()` does when `sandboxId` names a sandbox that is closed or
   * gone: `'best-effort'` (the default) finds or creates one for the logical
   * id, `'required'` throws a `SandboxError` with code
   * `SANDBOX_REATTACH_FAILED`.
   */
  reattach?: 'best-effort' | 'required';
  /**
   * How long a command that `executeCommand()` runs may take before the guest
   * ends it (exit code 124), when the call names no `timeout` of its own.
   * Without it, a command runs until it ends. Background processes are not
   * bounded by it.
   */
  commandTimeoutMs?: number;
  /**
   * How long a start, or a resume, may wait for the sandbox to run, and how
   * long any other call may spend waiting to be sent again once it had no
   * answer. A call the sandbox is answering, such as a long command's output,
   * is not bounded by it. Without it, until the sandbox runs or its start fails.
   */
  readyTimeoutMs?: number;
  /**
   * The networks that may reach a port opened by `networking.getPortUrl()`,
   * such as `['203.0.113.0/24']`. Without it the install's default list decides.
   */
  portsFrom?: string[];
  /**
   * The checkpoint that `snapshot()` writes, and that a new sandbox with no
   * running one to reconnect to goes on from. Defaults to the logical id.
   */
  checkpointName?: string;
  /**
   * The checkpoint a new sandbox goes on from when `checkpointName` has none
   * yet. `snapshot()` never writes it.
   */
  seedCheckpointName?: string;
  /** Instructions for `getInstructions()`. A string replaces the default; a function receives it. */
  instructions?: InstructionsOption;
}

/**
 * A Sahara sandbox as a Mastra workspace sandbox.
 *
 * - `start()` reconnects to the sandbox made for this id, resuming it if it is
 *   paused, or creates one, from the newest checkpoint if there is one.
 * - `stop()` pauses it at once: its memory, disk and processes are kept, the
 *   processes paused, and its host is let go. The processes this instance
 *   follows are followed again after the next `start()`.
 * - `destroy()` closes it for good. Its checkpoints are kept.
 * - `snapshot()` keeps its disk and running processes as its checkpoint.
 *
 * @example
 * ```typescript
 * import { Workspace } from "@mastra/core/workspace";
 * import { SaharaSandbox } from "@mastra/sahara";
 *
 * const sandbox = new SaharaSandbox({ id: "project-42", pauseAfterMs: 10 * 60_000 });
 * const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });
 * ```
 */
export class SaharaSandbox extends MastraSandbox<Sandbox> {
  readonly id: string;
  readonly name = 'SaharaSandbox';
  readonly provider = 'sahara';
  status: ProviderStatus = 'pending';
  override readonly supportsCheckpoints = true;

  declare readonly processes: SaharaProcessManager;

  declare readonly mounts: MountManager;

  /** The sandbox's disk, through the install's file API. Pass it to the workspace for the file tools. */
  readonly filesystem: SaharaFilesystem;

  override readonly networking: SandboxNetworking = {
    getPortUrl: async (port: number): Promise<string | null> => {
      if (this.status !== 'running' || this.#sandboxId === undefined) {
        return null;
      }
      try {
        const opened = await this.retryOnDead(() =>
          this.reach(id =>
            this.client.openPort(id, port, this.#portsFrom === undefined ? {} : { from: this.#portsFrom }),
          ),
        );
        return opened.url;
      } catch (error) {
        // An install with no domain for the web, or a port it does not open,
        // exposes none.
        if (answered(error, 'rejected')) {
          return null;
        }
        throw error;
      }
    },
  };

  #client: SaharaClient | undefined;
  // The Sahara sandbox this instance runs on, once it has started.
  #sandboxId: string | undefined;
  // The one the caller named to reattach to, until it is found or given up.
  #wanted: string | undefined;
  #restoredFrom: string | undefined;
  #createdAt: Date | undefined;
  #deadlineMs: number | null = null;
  // Set by `_reset()`: the next sandbox made goes on from the checkpoint's
  // disk alone, so that what broke the last one is not brought back.
  #fresh = false;
  #heartbeat: ReturnType<typeof setInterval> | undefined;
  #retrying = false;

  readonly #key: string;
  readonly #apiUrl: string | undefined;
  readonly #apiToken: string | undefined;
  readonly #image: string | undefined;
  readonly #labels: Record<string, string>;
  readonly #ttlMs: number | undefined;
  readonly #pauseAfterMs: number | null;
  readonly #reattach: 'best-effort' | 'required';
  readonly #readyTimeoutMs: number | undefined;
  readonly #portsFrom: string[] | undefined;
  readonly #checkpointName: string;
  readonly #seedCheckpointName: string | undefined;
  readonly #instructions: InstructionsOption | undefined;
  readonly #options: SaharaSandboxOptions;

  constructor(options: SaharaSandboxOptions = {}) {
    super({ ...options, name: 'SaharaSandbox', processes: new SaharaProcessManager() });
    this.id = options.id ?? `sahara-sandbox-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
    this.#key = keyOf('sandbox', this.id);
    this.#client = options.client;
    this.#wanted = options.sandboxId;
    this.#apiUrl = options.apiUrl;
    this.#apiToken = options.apiToken;
    this.#image = options.image;
    this.#labels = { ...options.labels };
    this.#ttlMs = options.ttlMs;
    this.#pauseAfterMs = options.pauseAfterMs === undefined ? DEFAULT_PAUSE_AFTER_MS : options.pauseAfterMs;
    this.#reattach = options.reattach ?? 'best-effort';
    if (options.commandTimeoutMs !== undefined) {
      this.defaultCommandTimeout = options.commandTimeoutMs;
    }
    this.#readyTimeoutMs = options.readyTimeoutMs;
    this.#portsFrom = options.portsFrom;
    this.#checkpointName = options.checkpointName ?? this.id;
    this.#seedCheckpointName = options.seedCheckpointName;
    this.#instructions = options.instructions;
    this.#options = { ...options };
    this.filesystem = new SaharaFilesystem(this);
    for (const own of [SANDBOX_LABEL, CHECKPOINT_LABEL, TAKEN_LABEL]) {
      if (own in this.#labels) {
        throw new Error(`${LOG_PREFIX} the label "${own}" is the adapter's own`);
      }
    }
  }

  /**
   * The Sahara sandbox's id (`sb_…`), once the sandbox has started, and
   * undefined before. Keep it and pass it as `sandboxId` to reattach to the
   * same sandbox later.
   */
  get sandboxId(): string | undefined {
    return this.#sandboxId;
  }

  /** The checkpoint that `snapshot()` writes. */
  get checkpointName(): string {
    return this.#checkpointName;
  }

  /** The Sahara client, for calls the adapter does not wrap. */
  get client(): SaharaClient {
    const client = this.#client ?? new Client(this.#apiUrl, this.#apiToken);
    this.#client = client;
    return client;
  }

  /**
   * The client and the Sahara sandbox's id, for a call to the sandbox.
   *
   * @throws {SandboxNotReadyError} If the sandbox has not been started.
   */
  connection(): { client: SaharaClient; sandboxId: string } {
    if (this.#sandboxId === undefined) {
      throw new SandboxNotReadyError(this.id);
    }
    return { client: this.client, sandboxId: this.#sandboxId };
  }

  /**
   * A sibling sandbox with this one's configuration and the given overrides.
   * It makes no call: the clone creates or reconnects on its own `start()`.
   *
   * Its checkpoint is its own (`checkpointName`, or its id), never this
   * sandbox's: name this one's as its `seedCheckpointName` to fork it, with
   * its processes, from this sandbox's last `snapshot()`.
   * `idleTimeoutMinutes` becomes `pauseAfterMs`, since an idle Sahara sandbox
   * is paused with its state rather than ended; 0 or less pauses it only on
   * `stop()` (`pauseAfterMs: null`).
   */
  clone(options: SandboxCloneOptions = {}): SaharaSandbox {
    const {
      id: _id,
      sandboxId: _sandboxId,
      checkpointName: _name,
      seedCheckpointName: _seed,
      pauseAfterMs,
      ...base
    } = this.#options;
    let pausing: Pick<SaharaSandboxOptions, 'pauseAfterMs'> = pauseAfterMs === undefined ? {} : { pauseAfterMs };
    if (options.idleTimeoutMinutes !== undefined) {
      pausing = {
        pauseAfterMs: options.idleTimeoutMinutes > 0 ? Math.ceil(options.idleTimeoutMinutes * 60_000) : null,
      };
    }
    return new SaharaSandbox({
      ...base,
      ...(this.#client !== undefined && { client: this.#client }),
      ...(options.id !== undefined && { id: options.id }),
      ...(options.sandboxId !== undefined && { sandboxId: options.sandboxId }),
      ...(options.env !== undefined && { env: options.env }),
      ...(options.workingDirectory !== undefined && { workingDirectory: options.workingDirectory }),
      ...(options.checkpointName !== undefined && { checkpointName: options.checkpointName }),
      ...(options.seedCheckpointName !== undefined && { seedCheckpointName: options.seedCheckpointName }),
      ...pausing,
    });
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * The Sahara sandbox to reconnect to: the one named by `sandboxId`, or else
   * one that carries this logical id's label, while it can still be used.
   * Errors other than "not there" propagate: a second sandbox made on a
   * transient or an auth error would be worse than failing.
   */
  protected override async find(): Promise<Sandbox | undefined> {
    const wanted = this.#wanted;
    if (wanted !== undefined) {
      const named = await this.#read(wanted);
      if (named !== undefined && !GONE.has(named.phase)) {
        return named;
      }
      if (this.#reattach === 'required') {
        throw new SandboxError(
          `${LOG_PREFIX} sandbox ${wanted} is ${named === undefined ? 'gone' : named.phase}, and reattach is required`,
          'SANDBOX_REATTACH_FAILED',
          { sandboxId: wanted, ...(named !== undefined && { phase: named.phase }) },
        );
      }
      this.#wanted = undefined;
    }
    for await (const sandbox of this.client.sandboxes({ labels: { [SANDBOX_LABEL]: this.#key } })) {
      if (!GONE.has(sandbox.phase)) {
        return sandbox;
      }
    }
    return undefined;
  }

  /** Adopt a sandbox that is there: wait for it if it is starting, and resume it if it is paused. */
  protected override async connect(existing: Sandbox): Promise<void> {
    this.#sandboxId = existing.id;
    this.#wanted = existing.id;
    this.#fresh = false;
    let sandbox = existing;
    if (sandbox.phase === 'paused') {
      sandbox = await this.#resumeSandbox(sandbox.id);
    } else if (sandbox.phase !== 'ready') {
      sandbox = await this.#ready(sandbox.id);
    }
    this.#createdAt ??= new Date();
    this.#deadlineMs = sandbox.deadline_ms;
    this.logger.debug(`${LOG_PREFIX} Reconnected to ${sandbox.id} (${sandbox.phase})`);
    this.#startHeartbeat(sandbox);
    this.processes.resume(sandbox.id);
    this.#mountAgain();
  }

  /**
   * Create a Sahara sandbox for this id: one that goes on from the newest
   * snapshot of its checkpoint, or of its seed, or a fresh one.
   */
  protected override async create(): Promise<void> {
    const client = this.client;
    const from = await this.#checkpoint();
    // Made once, here: a create whose answer was lost is sent again as the
    // same create, and makes one sandbox.
    const id = client.sandboxId();
    const create: Create = {
      labels: { ...this.#labels, [SANDBOX_LABEL]: this.#key },
      // A fork goes on with the processes its snapshot holds when it holds
      // them, and boots from its disk when it holds only that. One that goes
      // on and cannot have the memory fails its start, and never runs from
      // the disk alone: start() says why.
      ...(from === undefined
        ? this.#image !== undefined && { image: this.#image }
        : { snapshot: from.id, go_on: from.memory === true && !this.#fresh }),
      ...(this.#ttlMs !== undefined && { ttl_ms: this.#ttlMs }),
      ...(this.#pauseAfterMs !== null && { pause_after_ms: this.#pauseAfterMs }),
    };
    this.logger.debug(`${LOG_PREFIX} Creating ${id} for ${this.id}${from === undefined ? '' : ` from ${from.id}`}`);
    let sandbox: Sandbox;
    try {
      const created = await client.create(id, create);
      sandbox = await this.#ready(created.sandbox.id);
      await this.#makeWorkingDirectory(sandbox);
    } catch (error) {
      // Nothing else holds this id, so a sandbox that did not become ready is
      // closed here rather than left to its deadline.
      await client.close(id).catch(() => undefined);
      throw error;
    }
    this.#sandboxId = sandbox.id;
    this.#wanted = sandbox.id;
    this.#fresh = false;
    this.#restoredFrom = from?.id;
    this.#createdAt = new Date();
    this.#deadlineMs = sandbox.deadline_ms;
    this.#startHeartbeat(sandbox);
    // What this instance followed in a sandbox that is gone ended with it.
    this.processes.resume(sandbox.id);
    this.#mountAgain();
  }

  /**
   * Make the working directory in a sandbox just made, as Mastra's other
   * providers do: a command whose directory is not there cannot be started.
   * A sandbox that goes on from a checkpoint has it already, and making it
   * again changes nothing.
   */
  async #makeWorkingDirectory(sandbox: Sandbox): Promise<void> {
    const directory = this.workingDirectory;
    if (directory === undefined) {
      return;
    }
    const client = this.client;
    // Made once: a start whose answer was lost is sent again as the same command.
    const pid = ids.unique(randomBytes(16));
    const run = { boot: sandbox.boot, shell: `mkdir -p -- ${quote(directory)}`, cwd: '/', stdin: false };
    await this.reach(id => client.startCommand(id, pid, run), sandbox.id);
    for (;;) {
      const command = await this.reach(id => client.wait(id, pid, STEP_MS), sandbox.id);
      if (command.state === 'running') {
        continue;
      }
      if (command.exit_code !== 0) {
        throw new Error(
          `${LOG_PREFIX} could not make the working directory ${directory}: ${command.state}${command.failure === null ? '' : `, ${command.failure}`}`,
        );
      }
      return;
    }
  }

  /**
   * Pause the sandbox now: its memory, disk and processes are kept, the
   * processes paused, and its host is let go. The commands this instance
   * follows stop being followed first, since a read that is open is a use
   * that would resume it; they are followed again after the next `start()`.
   */
  override async stop(): Promise<void> {
    this.#stopHeartbeat();
    this.processes.pause();
    // A spawn already sent may start its command after this: it is waited
    // for, and its handle is born paused, so no read of it resumes the sandbox.
    await this.processes.spawnsSettled();
    // One that this instance never started is found first: a later program
    // with the same id pauses the sandbox an earlier one left running.
    if (this.#sandboxId === undefined) {
      const found = await this.#findLeft();
      if (found === undefined || found.phase === 'paused') {
        return;
      }
      this.#sandboxId = found.id;
    }
    try {
      await this.reach(id => this.client.pause(id));
    } catch (error) {
      // A sandbox that is closed, or that the install has forgotten, is as
      // stopped as one that is paused.
      if (error instanceof ApiError && (await this.#isGone())) {
        return;
      }
      throw error;
    }
  }

  /** Close the Sahara sandbox for good. Its checkpoints are kept. */
  override async destroy(): Promise<void> {
    this.#stopHeartbeat();
    this.processes.pause();
    // One that this instance never started is found first, as stop() does.
    const sandboxId = this.#sandboxId ?? (await this.#findLeft())?.id;
    if (sandboxId !== undefined) {
      try {
        await this.client.close(sandboxId);
        this.logger.debug(`${LOG_PREFIX} Closed ${sandboxId}`);
      } catch (error) {
        if (!answered(error, 'not_found')) {
          // Kept, so that destroy() can be called again to close it.
          this.#sandboxId = sandboxId;
          throw error;
        }
      }
    }
    this.#sandboxId = undefined;
    this.#wanted = undefined;
    this.processes.abandon('the sandbox was closed');
  }

  /**
   * Replace the sandbox with a fresh one, as Mastra's `recreate_sandbox` tool
   * does for a sandbox that stopped working: the sandbox is closed, and the
   * next call makes another. That one goes on from the checkpoint's disk, if
   * there is a checkpoint, but boots afresh, without the processes and memory
   * the checkpoint holds, so that what broke the last one is not brought
   * back.
   */
  override async _reset(options?: { timeoutMs?: number }): Promise<void> {
    this.#fresh = true;
    await super._reset(options);
  }

  /**
   * Keep the sandbox's disk and its running processes as its checkpoint
   * (`checkpointName`), and wait until it is stored. The sandbox runs on. The
   * checkpoint's earlier snapshots are deleted once this one is stored, so
   * that a checkpoint is its newest snapshot.
   *
   * It does nothing while the sandbox is not running, as when it is stopped
   * or has not been started: it neither resumes nor makes one to snapshot it.
   * `takeCheckpoint()` starts it first.
   *
   * Memory, and whatever secrets are in it, is stored with the snapshot.
   */
  override async snapshot(): Promise<void> {
    if (this.status !== 'running') {
      this.logger.debug(`${LOG_PREFIX} ${this.id} is ${this.status}: no checkpoint taken`);
      return;
    }
    await this.takeCheckpoint();
  }

  /**
   * `snapshot()`, returning the Sahara snapshot it took. A sandbox that is
   * stopped is resumed, and one that has not started is started, to take it.
   */
  async takeCheckpoint(): Promise<Snapshot> {
    await this.ensureRunning();
    const client = this.client;
    const key = keyOf('checkpoint', this.#checkpointName);
    const taken = Date.now();
    // Made once, here: a request whose answer was lost is sent again as the
    // same snapshot.
    const id = ids.bareId('snapshot', ids.unique(randomBytes(16)));
    // The caller's labels too, so that what selects its sandboxes selects their snapshots.
    const labels = { ...this.#labels, [CHECKPOINT_LABEL]: key, [TAKEN_LABEL]: String(taken) };
    await this.retryOnDead(() => this.reach(sandbox => client.takeSnapshot(sandbox, id, { labels })));
    let snapshot: Snapshot;
    do {
      snapshot = await client.snapshot(id, { withinMs: STEP_MS });
    } while (snapshot.state === 'taking');
    if (snapshot.state !== 'ready') {
      throw new Error(
        `${LOG_PREFIX} snapshot ${snapshot.id} of ${this.id} ${snapshot.state}: ${snapshot.reason ?? 'no reason given'}`,
      );
    }
    // Best effort: the snapshot is stored, and a failure to tidy the older
    // ones does not undo that.
    try {
      for await (const older of client.snapshots({ labels: { [CHECKPOINT_LABEL]: key } })) {
        if (older.id !== snapshot.id && newer(snapshot, older)) {
          await client.deleteSnapshot(older.id).catch((error: unknown) => {
            this.logger.debug(`${LOG_PREFIX} could not delete ${older.id}`, { error });
          });
        }
      }
    } catch (error) {
      this.logger.debug(`${LOG_PREFIX} could not list the older snapshots of ${this.#checkpointName}`, { error });
    }
    return snapshot;
  }

  /**
   * Mount a filesystem of S3 or of Google Cloud Storage at a path in the
   * sandbox (D363). Its mount config's bucket, prefix, region, endpoint,
   * read-only flag and credentials go to the sandbox's guest, which runs
   * mountpoint-s3 or gcsfuse; the credentials are kept only in the guest's
   * memory and a tmpfs, and never come back. The mount goes on through a
   * pause and a resume. A sandbox made again, from a checkpoint's disk, has
   * none, and the adapter mounts it again there.
   *
   * mountpoint-s3 writes a new file from its start to its end and replaces a
   * file whole: it appends to none and renames none.
   */
  override async mount(filesystem: WorkspaceFilesystem, mountPath: string): Promise<MountResult> {
    const config = filesystem.getMountConfig?.();
    const request = config === undefined ? undefined : mountRequest(config, mountPath);
    if (request === undefined) {
      const error = `a ${config?.type ?? 'filesystem without a mount config'} is not one a Sahara sandbox mounts: it mounts s3 and gcs`;
      this.mounts.set(mountPath, { filesystem, state: 'unsupported', error });
      return { success: false, mountPath, error };
    }
    this.mounts.set(mountPath, { filesystem, state: 'mounting', ...(config !== undefined && { config }) });
    try {
      await this.ensureRunning();
      await this.retryOnDead(() => this.reach(id => this.client.mount(id, request)));
    } catch (error) {
      if (!(error instanceof ApiError)) {
        this.mounts.set(mountPath, { filesystem, state: 'error', error: String(error) });
        throw error;
      }
      // An image without the tool, or a guest older than mounts: the
      // workspace still works through the filesystem's own calls.
      const unavailable =
        error.kind === 'rejected' && /has no (mount-s3|gcsfuse)|does not support mounts/.test(error.message);
      this.mounts.set(mountPath, { filesystem, state: unavailable ? 'unavailable' : 'error', error: error.message });
      return { success: false, mountPath, error: error.message, ...(unavailable && { unavailable }) };
    }
    this.mounts.set(mountPath, { filesystem, state: 'mounted', ...(config !== undefined && { config }) });
    return { success: true, mountPath };
  }

  /** Unmount what is mounted at a path in the sandbox, and remove its directory. */
  override async unmount(mountPath: string): Promise<void> {
    if (this.#sandboxId !== undefined) {
      await this.retryOnDead(() => this.reach(id => this.client.unmount(id, mountPath)));
    }
    this.mounts.delete(mountPath);
  }

  /**
   * Mount again, in a sandbox just made or adopted, what this instance had
   * mounted: a mount the guest still holds is answered as it was, and one a
   * sandbox made from a disk alone lost is made again.
   */
  #mountAgain(): void {
    for (const [path, entry] of this.mounts.entries) {
      if (entry.state === 'mounted') {
        this.mounts.set(path, { filesystem: entry.filesystem, state: 'pending' });
      }
    }
  }

  override async getInfo(): Promise<SandboxInfo> {
    return {
      id: this.id,
      name: this.name,
      provider: this.provider,
      status: this.status,
      createdAt: this.#createdAt ?? new Date(),
      mounts: [...this.mounts.entries]
        .filter(([, entry]) => entry.state === 'mounted')
        .map(([path, entry]) => ({ path, filesystem: entry.filesystem.provider })),
      ...(this.#deadlineMs !== null && { timeoutAt: new Date(this.#deadlineMs) }),
      metadata: {
        ...(this.#sandboxId !== undefined && { sandboxId: this.#sandboxId }),
        image: this.#image ?? "the install's base image",
        checkpointName: this.#checkpointName,
        ...(this.#seedCheckpointName !== undefined && { seedCheckpointName: this.#seedCheckpointName }),
        ...(this.#restoredFrom !== undefined && { restoredFrom: this.#restoredFrom }),
        ...(this.#pauseAfterMs !== null && { pauseAfterMs: this.#pauseAfterMs }),
        ...(this.#ttlMs !== undefined && { ttlMs: this.#ttlMs }),
      },
    };
  }

  override getInstructions(options?: { requestContext?: RequestContext }): string {
    const image = this.#image ?? "the install's base image";
    const defaultInstructions =
      `Sahara sandbox: a Linux microVM (${image}) with its own disk, network and processes. ` +
      'Commands run in a login shell as root, in /root unless told otherwise. ' +
      'Files, installed packages and background processes are kept while the sandbox is paused between uses. ' +
      'A server listening on a port can be reached from the internet at the address networking.getPortUrl(port) returns, when the install has a domain for it.';
    if (this.#instructions === undefined) {
      return defaultInstructions;
    }
    if (typeof this.#instructions === 'string') {
      return this.#instructions;
    }
    return this.#instructions({
      defaultInstructions,
      ...(options?.requestContext !== undefined && { requestContext: options.requestContext }),
    });
  }

  /**
   * Write files into the sandbox, each one whole: a file is replaced with
   * exactly the given content or not changed. Missing parent directories are
   * made. Relative paths are taken from the working directory.
   */
  override async writeFiles(files: SandboxFileInput[], options: WriteFilesOptions = {}): Promise<void> {
    for (const file of files) {
      if (file.mode !== undefined) {
        validateSandboxFileMode(file.mode);
      }
    }
    if (files.length === 0) {
      return;
    }
    const aborted = (): void => {
      if (options.abortSignal?.aborted === true) {
        throw new SandboxAbortError('writeFiles', options.abortSignal.reason);
      }
    };
    aborted();
    await this.ensureRunning();
    for (const file of files) {
      aborted();
      const bytes = typeof file.content === 'string' ? new TextEncoder().encode(file.content) : file.content;
      await this.filesystem.put(this.resolve(file.path), bytes, file.mode === undefined ? {} : { mode: file.mode });
    }
  }

  /** A path in the sandbox: an absolute one as it is, a relative one from the working directory. */
  resolve(path: string): string {
    return path.startsWith('/') ? posix.normalize(path) : posix.resolve('/', this.workingDirectory ?? '/root', path);
  }

  // ---------------------------------------------------------------------------
  // Reaching the sandbox
  // ---------------------------------------------------------------------------

  /**
   * @internal Make `call`, a call to the sandbox that is safe to send again,
   * and send it again for as long as the sandbox is on its way to taking it.
   *
   * A call to a paused sandbox resumes it, and is held until the sandbox runs
   * again; one to a sandbox being paused is held until it is paused, then
   * resumes it. That can take longer than the client's patience for one call:
   * a crowd of resumes took 21 to 28 s each (a bench on 2026-12-07), against
   * the client's 30 s. A call that had no answer, or that the install said to
   * send again later, is sent again while a read of the sandbox says it is
   * still there (paused, resuming, starting), and once more after the read says
   * it runs. Only `readyTimeoutMs` bounds it: from the first call of a
   * `wake`, which resumes the sandbox, and otherwise from the first failure.
   * A call sent to a sandbox that runs is not cut short by it, so a long one,
   * such as a wait for a command, is not failed while it goes on. A sandbox
   * that is gone is left to `retryOnDead`.
   */
  async reach<T>(
    call: (sandboxId: string) => Promise<T>,
    sandboxId?: string,
    options?: { wake?: boolean },
  ): Promise<T> {
    const id = sandboxId ?? this.connection().sandboxId;
    const bound = (): number | undefined =>
      this.#readyTimeoutMs === undefined ? undefined : Date.now() + this.#readyTimeoutMs;
    let deadline = options?.wake === true ? bound() : undefined;
    // Whether the call goes to a sandbox not yet running, which holds it.
    let held = options?.wake === true;
    let onceMore = true;
    for (;;) {
      try {
        return await within(call(id), held ? deadline : undefined);
      } catch (error) {
        deadline ??= bound();
        const after = againAfter(error);
        if (after === undefined || error instanceof ReadyTimeoutError) {
          throw error;
        }
        // The install's delay holds whatever the sandbox's phase: the next
        // call goes no sooner, and not at all when the deadline comes first.
        const retryAt = Date.now() + after;
        if (deadline !== undefined && retryAt >= deadline) {
          throw error;
        }
        const sandbox = await within(this.#read(id), deadline, error);
        if (sandbox === undefined || GONE.has(sandbox.phase) || sandbox.diagnosis?.cause === 'start_failing') {
          throw error;
        }
        held = sandbox.phase !== 'ready';
        if (sandbox.phase === 'ready') {
          // A call with no answer is sent once more to a ready sandbox; one the
          // install asked to be sent again later is sent again, whatever the
          // sandbox's phase.
          if (!onceMore && !(error instanceof ApiError)) {
            throw error;
          }
          onceMore = false;
        } else {
          onceMore = true;
        }
        if (sandbox.phase === 'pending' || sandbox.phase === 'starting') {
          // On its way to a host: wait until it runs, rather than ask again
          // and again meanwhile.
          const waited = await within(
            this.client.sandbox(id, { readyWithinMs: stepWithin(deadline) }),
            deadline,
            error,
          );
          held = waited.phase !== 'ready';
        }
        const wait = retryAt - Date.now();
        if (wait > 0) {
          await sleep(wait);
        }
        if (deadline !== undefined && Date.now() >= deadline) {
          throw error;
        }
      }
    }
  }

  /**
   * @internal Run `fn`, and if it fails because the Sahara sandbox is gone
   * (closed outside the adapter, or ended by its deadline), start another and
   * run `fn` once more. The new one goes on from the checkpoint, if there is
   * one.
   */
  async retryOnDead<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      const failed = this.#sandboxId;
      if (
        this.#retrying ||
        !(error instanceof ApiError || error instanceof TransportError) ||
        !(await this.#isGone(failed))
      ) {
        throw error;
      }
      // Another call may have replaced the sandbox meanwhile: that one is not gone.
      if (this.#sandboxId !== failed) {
        return fn();
      }
      this.logger.debug(`${LOG_PREFIX} ${this.#sandboxId} is gone; starting another`);
      // A call made by the start in flight (its onStart hook) cannot wait for
      // that start: fail it, and leave the sandbox as it is, so the start
      // settles and a later call meets the gone sandbox and starts again.
      if (this._startPromise !== undefined) {
        throw error;
      }
      this.#stopHeartbeat();
      this.#sandboxId = undefined;
      this.status = 'stopped';
      this.#retrying = true;
      try {
        await this.ensureRunning();
        return await fn();
      } finally {
        this.#retrying = false;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  /**
   * Resume a paused sandbox: one call to its guest, which the install holds
   * until the sandbox runs again. A status read resumes nothing.
   */
  async #resumeSandbox(sandboxId: string): Promise<Sandbox> {
    let refused: ApiError | undefined;
    try {
      await this.reach(id => this.client.listFiles(id, '/', { depth: 0 }), sandboxId, { wake: true });
    } catch (error) {
      // An answer from the guest, whatever it says, may be one from a sandbox
      // that runs; what the sandbox is now is read below.
      if (!(error instanceof ApiError)) {
        throw error;
      }
      refused = error;
    }
    const sandbox = await this.#ready(sandboxId);
    // Still paused: the wake was refused, not answered by a running guest.
    if (refused !== undefined && sandbox.phase === 'paused') {
      throw refused;
    }
    return sandbox;
  }

  /**
   * Wait until the sandbox is ready (or paused, which the next call resumes),
   * for at most `readyTimeoutMs`. It throws when the sandbox closes, when the
   * install says its start is failing, or when the wait runs out.
   */
  async #ready(sandboxId: string): Promise<Sandbox> {
    const deadline = this.#readyTimeoutMs === undefined ? undefined : Date.now() + this.#readyTimeoutMs;
    for (;;) {
      const sandbox = await this.client.sandbox(sandboxId, { readyWithinMs: stepWithin(deadline) });
      // A phase of a later build is one a sandbox can be used in.
      const on = sandbox.phase === 'pending' || sandbox.phase === 'starting';
      if (!on && !GONE.has(sandbox.phase)) {
        return sandbox;
      }
      const failing = sandbox.diagnosis?.cause === 'start_failing';
      const waits = on && !failing;
      if (!waits || (deadline !== undefined && Date.now() >= deadline)) {
        const why = sandbox.diagnosis?.summary ?? `it is ${sandbox.phase}`;
        throw new Error(`${LOG_PREFIX} sandbox ${sandboxId} is not ready: ${why}`);
      }
    }
  }

  /** The ready snapshot to start from: the newest of the checkpoint's, or else of the seed's. */
  async #checkpoint(): Promise<Snapshot | undefined> {
    for (const name of [this.#checkpointName, this.#seedCheckpointName]) {
      if (name === undefined) {
        continue;
      }
      let newest: Snapshot | undefined;
      for await (const snapshot of this.client.snapshots({
        labels: { [CHECKPOINT_LABEL]: keyOf('checkpoint', name) },
      })) {
        if (snapshot.state === 'ready' && (newest === undefined || newer(snapshot, newest))) {
          newest = snapshot;
        }
      }
      if (newest !== undefined) {
        return newest;
      }
    }
    return undefined;
  }

  /**
   * The sandbox an earlier program left for this id, for a stop or a close
   * of an instance that never started: one that is gone is nothing to stop,
   * even where reattaching is required.
   */
  async #findLeft(): Promise<Sandbox | undefined> {
    try {
      return await this.find();
    } catch (error) {
      if (error instanceof SandboxError && error.code === 'SANDBOX_REATTACH_FAILED') {
        return undefined;
      }
      throw error;
    }
  }

  /** The sandbox, or undefined when the install has none by that id. */
  async #read(sandboxId: string): Promise<Sandbox | undefined> {
    try {
      return await this.client.sandbox(sandboxId);
    } catch (error) {
      if (answered(error, 'not_found')) {
        return undefined;
      }
      throw error;
    }
  }

  async #isGone(sandboxId: string | undefined = this.#sandboxId): Promise<boolean> {
    if (sandboxId === undefined) {
      return true;
    }
    try {
      const sandbox = await this.#read(sandboxId);
      return sandbox === undefined || GONE.has(sandbox.phase);
    } catch {
      return false;
    }
  }

  /**
   * A sandbox that the install closes when it goes without a heartbeat (an
   * idle timeout, which an install may give every sandbox by default) is kept
   * alive while the adapter holds it running.
   */
  #startHeartbeat(sandbox: Sandbox): void {
    this.#stopHeartbeat();
    const idle = sandbox.idle_timeout_ms;
    if (!idle) {
      return;
    }
    // Derived, paces: three heartbeats in each idle window, so that one lost
    // heartbeat does not close the sandbox.
    const every = Math.max(1, Math.floor(idle / 3));
    const sandboxId = sandbox.id;
    this.#heartbeat = setInterval(() => {
      this.client.heartbeat(sandboxId).catch((error: unknown) => {
        this.logger.debug(`${LOG_PREFIX} heartbeat for ${sandboxId} failed`, { error });
      });
    }, every);
    this.#heartbeat.unref();
  }

  #stopHeartbeat(): void {
    if (this.#heartbeat !== undefined) {
      clearInterval(this.#heartbeat);
    }
    this.#heartbeat = undefined;
  }
}

/** When a snapshot of a checkpoint was taken, by its label. */
function takenAt(snapshot: Snapshot): number {
  const taken = Number(snapshot.labels?.[TAKEN_LABEL]);
  return Number.isSafeInteger(taken) ? taken : 0;
}

/**
 * Whether `a` was taken after `b`: by the time it was taken, and for two
 * taken in the same millisecond by id, so that every place that orders a
 * checkpoint's snapshots orders them the same way.
 */
function newer(a: Snapshot, b: Snapshot): boolean {
  const order = takenAt(a) - takenAt(b);
  return order !== 0 ? order > 0 : a.id > b.id;
}

/** One step of a wait that ends at `deadline`, or of one with no end. */
/** `readyTimeoutMs` ran out while a call to the sandbox was pending. */
class ReadyTimeoutError extends Error {}

/**
 * Settle with `promise`, or reject once `deadline` passes: with `late` when
 * given, else a {@link ReadyTimeoutError}. The pending call is left to settle
 * on its own.
 */
function within<T>(promise: Promise<T>, deadline: number | undefined, late?: unknown): Promise<T> {
  if (deadline === undefined) {
    return promise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(late ?? new ReadyTimeoutError(`${LOG_PREFIX} no answer within readyTimeoutMs`)),
      Math.max(0, deadline - Date.now()),
    );
  });
  promise.catch(() => {});
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

function stepWithin(deadline: number | undefined): number {
  return deadline === undefined ? STEP_MS : Math.max(0, Math.min(STEP_MS, deadline - Date.now()));
}

/**
 * The Sahara mount a Mastra mount config asks for: `s3` as `@mastra/s3`'s
 * `S3MountConfig` has it, and `gcs` as `@mastra/gcs`'s `GCSMountConfig`.
 * Undefined for any other type.
 */
export function mountRequest(config: FilesystemMountConfig, path: string): MountRequest | undefined {
  const fields = config as FilesystemMountConfig & Record<string, unknown>;
  const text = (name: string): string | undefined =>
    typeof fields[name] === 'string' ? (fields[name] as string) : undefined;
  const prefix = text('prefix')?.replace(/^\/+|\/+$/g, '');
  const owner = fields['owner'] as { uid?: number; gid?: number } | undefined;
  let source: MountSource;
  if (config.type === 's3') {
    const bucket = text('bucket');
    if (bucket === undefined) {
      return undefined;
    }
    const [region, endpoint, id, secret, token] = [
      'region',
      'endpoint',
      'accessKeyId',
      'secretAccessKey',
      'sessionToken',
    ].map(text);
    source = {
      s3: {
        bucket,
        ...(prefix !== undefined && prefix !== '' && { prefix }),
        // R2's `auto` names no region: its endpoint says where it is.
        ...(region !== undefined && region !== 'auto' && { region }),
        ...(endpoint !== undefined && { endpoint }),
        ...(id !== undefined && { access_key_id: id }),
        ...(secret !== undefined && { secret_access_key: secret }),
        ...(token !== undefined && { session_token: token }),
      },
    };
  } else if (config.type === 'gcs') {
    const bucket = text('bucket');
    const key = text('serviceAccountKey');
    if (bucket === undefined) {
      return undefined;
    }
    source = {
      gcs: {
        bucket,
        ...(prefix !== undefined && prefix !== '' && { prefix }),
        ...(key !== undefined && { service_account_key: key }),
      },
    };
  } else {
    return undefined;
  }
  return {
    path,
    read_only: fields['readOnly'] === true,
    ...(owner?.uid !== undefined && { uid: owner.uid }),
    ...(owner?.gid !== undefined && { gid: owner.gid }),
    source,
  };
}
