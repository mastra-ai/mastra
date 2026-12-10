/**
 * LambdaMicrovmSandbox: a Mastra workspace sandbox on an AWS Lambda MicroVM.
 *
 * One sandbox `id` is one MicroVM at a time. AWS gives a VM no name, so a registry maps the id to the VM; `start()`
 * uses the registered VM (resuming it if suspended) or launches one. `stop()` suspends the VM, `destroy()` terminates it.
 *
 * The idle policy is always sent: the console's defaults would end a suspended VM five minutes after `stop()`.
 *
 * A VM ends on its own after at most 8 hours. The sandbox then forgets it and starts a new one on its next call, and a
 * call that was about to start work is retried once there (`retryOnDead`), as the E2B and Daytona providers do.
 *
 * Files beyond the VM's own disk come from S3 Files `volumes` or the workspace's portable `mounts`, both checked again
 * at every start and resume. The VM's lifecycle state always comes from GetMicrovm, never from sandboxd. A sandboxd on
 * an older protocol is replaced at start; one on another protocol is refused.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { posix as posixPath } from 'node:path';
import {
  GetMicrovmCommand,
  LambdaMicrovmsClient,
  RunMicrovmCommand,
  SuspendMicrovmCommand,
  TerminateMicrovmCommand,
} from '@aws-sdk/client-lambda-microvms';
import type { IdlePolicy, Logging } from '@aws-sdk/client-lambda-microvms';
import type { MastraCompositeStore } from '@mastra/core/storage';
import {
  MastraSandbox,
  SandboxAbortError,
  SandboxError,
  SandboxNotReadyError,
  assertModesUnsupported,
} from '@mastra/core/workspace';
import type {
  CommandResult,
  ExecuteCommandOptions,
  FilesystemMountConfig,
  MastraSandboxOptions,
  MountManager,
  MountResult,
  WorkspaceFilesystem,
  ProviderStatus,
  SandboxCloneOptions,
  SandboxFileInput,
  SandboxInfo,
  SandboxStartOptions,
  SandboxStartOutcome,
  SandboxStartResult,
  WriteFilesOptions,
} from '@mastra/core/workspace';
import { shellQuote } from '../utils/shell-quote';
import { abortable, DEFAULT_UNRESPONSIVE_MS, Endpoint, MicrovmGoneError, SandboxdError, sleep } from './endpoint';
import { LambdaMicrovmFilesystem } from './filesystem';
import { mountS3, MountToolMissingError, isMountPointCommand } from './mounts';
import type { LambdaMicrovmMountConfig, LambdaMicrovmS3MountConfig, MountContext } from './mounts';
import { LambdaMicrovmProcessManager } from './process-manager';
import { InMemoryMicrovmRegistry, registryForStorage } from './registry';
import type { MicrovmRecord, MicrovmRegistry } from './registry';
import { runInVm } from './vm-command';
import { S3FilesVolumes, VolumesRemovedError, overlaps } from './volumes';
import type { LambdaMicrovmVolumeCredentials, LambdaMicrovmVolumes } from './volumes';

/** Allowlist pattern for mount paths: absolute path with safe characters only. */
const SAFE_MOUNT_PATH = /^\/[a-zA-Z0-9_.\-/]+$/;

function validateMountPath(mountPath: string): void {
  if (!SAFE_MOUNT_PATH.test(mountPath) || mountPath.split('/').includes('..')) {
    throw new Error(
      `Invalid mount path: ${mountPath}. Must be an absolute path with alphanumeric, dash, dot, underscore, or slash characters only.`,
    );
  }
  // The kernel lists a mount by its canonical path: one given otherwise (`/data/`, `/data/.`, `//data`) would mount, then
  // never match /proc/self/mountinfo, so it would be reported failed and never found again.
  const canonical = posixPath.normalize(mountPath).replace(/(.)\/$/, '$1');
  if (canonical !== mountPath) {
    throw new Error(`Invalid mount path: ${mountPath}. Use its canonical form, ${canonical}.`);
  }
}

export { InMemoryMicrovmRegistry, MICROVM_STATE_TYPE, StorageMicrovmRegistry } from './registry';
export type { MicrovmRecord, MicrovmRegistry } from './registry';

/** Allowlist for marker filenames from ls output, e.g. "mount-abc123". */
const SAFE_MARKER_NAME = /^mount-[a-z0-9]+$/;
/** Where the sandbox records the mounts it made (MountManager markers), so a later start knows its own from others. */
const MARKER_DIR = '/tmp/.mastra-mounts';
/** How long a FUSE mount point may take to answer `stat` before it counts as stale. */
const MOUNT_STAT_SECONDS = 5;

/** A VM's sandboxd speaks another protocol than this package. */
class ProtocolMismatchError extends SandboxError {
  constructor(
    message: string,
    readonly protocol: number,
  ) {
    super(message, 'SANDBOXD_PROTOCOL_MISMATCH', { protocol });
    this.name = 'ProtocolMismatchError';
  }
}

/**
 * The registry of every sandbox that is given neither storage nor a registry: one per process, so sandboxes constructed
 * with the same id in this process (per request, per thread) find the same VM rather than each launching one.
 */
const processRegistry = new InMemoryMicrovmRegistry();

/**
 * The registry entry that holds its namespace: a random value written once, which every launch token includes, so
 * sandboxes on separate registries never share a VM through AWS's token replay.
 */
const NAMESPACE_ID = '__lambda-microvms-namespace__';
const namespaces = new WeakMap<MicrovmRegistry, Promise<string>>();

/** The registry's namespace, created on first use. A registry that can't be read or written gets one for this call. */
function namespaceOf(registry: MicrovmRegistry): Promise<string> {
  let ns = namespaces.get(registry);
  if (!ns) {
    ns = (async () => {
      const found = await registry.get(NAMESPACE_ID);
      if (found) return found.microvmId;
      const mine = crypto.randomUUID();
      if (await registry.put(NAMESPACE_ID, { microvmId: mine, endpoint: '' })) return mine;
      // Another process wrote one first.
      return (await registry.get(NAMESPACE_ID))?.microvmId ?? mine;
    })();
    namespaces.set(registry, ns);
    ns.catch(() => namespaces.delete(registry));
  }
  return ns.catch(() => crypto.randomUUID());
}

/** The idle policy, as RunMicrovm takes it (Lambda MicroVMs `IdlePolicy`); any field left out takes this provider's default. */
export type LambdaMicrovmIdlePolicy = Partial<IdlePolicy>;

export interface LambdaMicrovmSandboxOptions extends Omit<MastraSandboxOptions, 'processes'> {
  /** The logical id: the same id finds the same VM. Generated when not given. */
  id?: string;
  /**
   * The MicroVM image's ARN, built with sandboxd as its hooks and API server. (RunMicrovm's reference asks for the
   * ARN; a VM found for this id is checked against the image only when this is an ARN.)
   */
  image: string;
  /**
   * The image version to run. When given, a VM found for this id on an older version is ended and a new one started
   * (one on a newer version is used), so a new image reaches every id at its next start instead of after the old VMs
   * run out. When not given, the image's latest active version at launch, and a VM found is used whatever its version.
   */
  imageVersion?: string;
  /** The role the VM runs with (AWS credentials inside the VM). None by default: the VM gets no AWS identity. */
  executionRoleArn?: string;
  /** Network connectors in and out. In defaults to AWS's HTTP_INGRESS connector for the region (the endpoint needs it). */
  ingressNetworkConnectors?: string[];
  egressNetworkConnectors?: string[];
  /**
   * Lambda MicroVMs' idle policy, which measures traffic through the VM's endpoint, sent with every RunMicrovm.
   *
   * - `maxIdleDurationSeconds`: suspend after this long without traffic, 60 to 28,800. Default 300 (5 minutes).
   * - `suspendedDurationSeconds`: terminate after this long suspended, 0 to 28,800 (0: as soon as it is suspended).
   *   Default `maximumDurationInSeconds`, so a VM that `stop()` suspended keeps its memory and disk until its lifetime
   *   ends.
   * - `autoResumeEnabled`: default false. The provider resumes a suspended VM itself when it needs it; with this on,
   *   any request to the endpoint resumes the VM, including a process handle's output poll after `stop()`. AWS then
   *   resumes it unseen, skipping the provider's checks after a resume, so it is refused with `volumes` or workspace
   *   mounts.
   *
   * The minimums are the IdlePolicy API reference's. The maximums are the lifetime's, beyond which neither can take
   * effect (the developer guide gives 28,800 for the idle time). The Lambda console's defaults are 300 s idle and 300 s
   * suspended. An attached
   * process handle polls through the endpoint, so a VM with a process still being read is not idle (see
   * LambdaMicrovmProcessManager).
   */
  idlePolicy?: LambdaMicrovmIdlePolicy;
  /**
   * The VM's wall-clock lifetime in seconds, suspended time included: AWS ends the VM when it runs out. 1 to 28,800
   * (8 hours, Lambda MicroVMs' maximum; RunMicrovm API reference).
   *
   * The lifetime is not what keeps cost down: the idle policy already suspends an idle VM and ends it after its
   * suspended time. A shorter lifetime would only end a VM that is in use, cutting its processes and losing its local
   * disk, so the default is the longest AWS allows, passed explicitly rather than left to AWS.
   *
   * @default 28_800
   */
  maximumDurationInSeconds?: number;
  /** Where the VM's logs go (RunMicrovm `logging`). */
  logging?: Logging;
  /** AWS region for the Lambda MicroVMs client. Falls back to the AWS SDK default region chain. */
  region?: string;
  /**
   * Preconfigured AWS SDK client. Use this for custom credentials, retry behavior, or tests. A client given here is
   * the caller's to destroy; one the sandbox builds itself is destroyed with the sandbox (`_destroy()`).
   */
  client?: LambdaMicrovmsClient;
  /**
   * The app's Mastra storage, the same instance given to `new Mastra({ storage })`: where the sandbox records its VM, so
   * every process on that database finds the same VM for the same `id`. The record is kept in the storage's
   * `threadState` domain (LibSQL and Postgres persist it). Without storage or a `registry`, one
   * {@link InMemoryMicrovmRegistry} shared by every such sandbox in this process.
   */
  storage?: MastraCompositeStore;
  /** Where logical ids map to VMs, for a store Mastra's storage can't reach. Takes precedence over `storage`. */
  registry?: MicrovmRegistry;
  /**
   * A command's time limit when the caller gives none, in ms: 5 minutes (`DEFAULT_COMMAND_TIMEOUT_MS`) by default, as
   * Mastra's E2B provider; 0 for none. At the limit sandboxd ends the processes in the command's session; the command
   * exits 124 if its main process is still running.
   */
  timeout?: number;
  /**
   * The longest one file read or write may take, in ms. By default a write gets 60 s plus 4 s per MiB (twice the time at
   * 0.5 MB/s, the smallest MicroVM's share of the endpoint's 2 MB/s per vCPU in the Lambda MicroVMs developer guide,
   * "Networking"), and a read has no total limit but fails after 60 s without a byte.
   */
  fileTransferTimeoutMs?: number;
  /**
   * How long a VM that AWS reports RUNNING may answer no request before the sandbox ends it as unreachable, in ms. Its
   * processes end (137) and the next call starts a new VM, rather than every call waiting on it until its lifetime runs
   * out. 5 minutes (`DEFAULT_UNRESPONSIVE_MS`) by default: five times a request's own timeout, and over twice the
   * longest a new VM gets to answer.
   *
   * @default 300_000
   */
  unresponsiveTimeoutMs?: number;
  /** Custom instructions that replace the default returned by `getInstructions()`. */
  instructions?: string;
  /**
   * S3 Files file systems to mount in the VM, on every start and resume, before `onStart` runs and before the request
   * that found the VM suspended: a list, or a function called each time (and at
   * {@link LambdaMicrovmSandbox.refreshVolumes}) for volumes that change. A volume that cannot be mounted fails the
   * start, or the call, and the next call tries again. The image needs amazon-efs-utils 4.0.0 or later with
   * `connection_mode = endpoint` (see the provider docs, "Storage").
   */
  volumes?: LambdaMicrovmVolumes;
  /**
   * End a VM rather than unmount a volume from it: anything running as root in the VM could mount the volume again,
   * or keep using it through files it holds open. When the VM has a volume mounted that `volumes` no longer lists (or
   * lists with another file system, access point, mode or region), a start that adopts it ends it and launches a new
   * one; any other check of the volumes (a resume, {@link LambdaMicrovmSandbox.refreshVolumes}) ends it and throws
   * {@link VolumesRemovedError}, and the next call starts a new VM. Off by default (the volume is unmounted, and
   * `refreshVolumes` returns its path).
   */
  replaceVmOnVolumeRemoval?: boolean;
  /**
   * The AWS credentials the VM mounts `volumes` with: fixed, or a provider the sandbox calls to renew them before they
   * expire. By default the mount uses the VM's own role (`executionRoleArn`).
   */
  volumeCredentials?: LambdaMicrovmVolumeCredentials;
}

/** Lambda MicroVMs' maximum lifetime (RunMicrovm: maximumDurationInSeconds, valid range 1 to 28,800). */
export const MAX_LIFETIME_SECONDS = 28_800;
/**
 * This provider's default idle time before AWS suspends a VM: 5 minutes, the Lambda console's default and E2B's
 * sandbox timeout.
 */
export const DEFAULT_MAX_IDLE_SECONDS = 300;
/** The shortest idle time AWS takes (IdlePolicy API reference: maxIdleDurationSeconds, minimum 60). */
export const MIN_IDLE_SECONDS = 60;
/** The sandboxd API protocol this package speaks (server/sandboxd.mjs `PROTOCOL`). */
export const SANDBOXD_PROTOCOL = 4;

/**
 * @internal After a failed suspend: the pause (ms) between the state reads right after it, times the attempt, and the
 * delays before each later read when those all fail. Tests shorten them.
 */
export const stopTiming = { retryMs: 500, recheckMs: [2_000, 10_000, 30_000, 60_000] };

function seconds(name: string, value: number | undefined, fallback: number, min = 1): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > MAX_LIFETIME_SECONDS) {
    throw new RangeError(`${name} must be a whole number from ${min} to ${MAX_LIFETIME_SECONDS}; got ${value}`);
  }
  return value;
}

function resolveIdlePolicy(given: LambdaMicrovmIdlePolicy | undefined, lifetime: number): IdlePolicy {
  return {
    maxIdleDurationSeconds: seconds(
      'idlePolicy.maxIdleDurationSeconds',
      given?.maxIdleDurationSeconds,
      DEFAULT_MAX_IDLE_SECONDS,
      MIN_IDLE_SECONDS,
    ),
    suspendedDurationSeconds: seconds(
      'idlePolicy.suspendedDurationSeconds',
      given?.suspendedDurationSeconds,
      lifetime,
      0,
    ),
    autoResumeEnabled: given?.autoResumeEnabled ?? false,
  };
}

/** How long a new or resumed VM gets to report RUNNING and have sandboxd answer: launch is seconds; this is slack. */
const READY_WAIT_MS = 120_000;
/** Launch tokens tried along an id's chain of ended VMs before a launch takes a token of its own. */
const LAUNCH_TOKEN_HOPS = 8;
const ENDED = new Set(['TERMINATING', 'TERMINATED']);
/** How long a suspend or terminate may wait out another transition of the same VM (ConflictException). */
const TRANSITION_WAIT_MS = 60_000;
const POLL_MS = 500;

const errorName = (e: unknown): string | undefined => (e as { name?: string } | undefined)?.name;
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Suspends and terminates in flight, by VM, in this process: a second `stop()` or `destroy()` of the same VM (from
 * another sandbox instance on the same id, or `_reset()`) joins the first rather than racing it.
 */
const transitions = new Map<string, Promise<unknown>>();
function once<T>(key: string, fn: () => Promise<T>): Promise<T> {
  let p = transitions.get(key) as Promise<T> | undefined;
  if (!p) {
    p = fn().finally(() => transitions.delete(key));
    transitions.set(key, p);
  }
  return p;
}

export class LambdaMicrovmSandbox extends MastraSandbox {
  readonly id: string;
  readonly name = 'LambdaMicrovmSandbox';
  readonly provider = 'lambda-microvms';
  status: ProviderStatus = 'pending';
  declare readonly processes: LambdaMicrovmProcessManager;
  declare readonly mounts: MountManager;
  /** Runs a command to completion. Always present: the base class builds it from the process manager. */
  declare executeCommand: (command: string, args?: string[], options?: ExecuteCommandOptions) => Promise<CommandResult>;

  private readonly client: LambdaMicrovmsClient;
  private readonly ownsClient: boolean;
  private readonly registry: MicrovmRegistry;
  private readonly opts: LambdaMicrovmSandboxOptions & { maximumDurationInSeconds: number };
  private readonly idle: IdlePolicy;
  private _endpoint?: Endpoint;
  private _createdAt?: Date;
  private _filesystem?: LambdaMicrovmFilesystem;
  readonly #volumes?: S3FilesVolumes;
  /** Resumes seen (a mount's tunnel may not survive a suspend), and how many of them the last good apply came after. */
  #resumes = 0;
  #appliedAt = 0;
  /** The last apply failed: the next call tries again. */
  #applyFailed = false;
  /** The volumes check under way and the VM it is for, shared by every call to that VM waiting on it. */
  #checking?: { endpoint: Endpoint; done: Promise<string[]> };
  /**
   * Counts stops, destroys and starts that got as far as the readers: a failed stop's late state read settles only while
   * no newer one has run.
   */
  #lifecycle = 0;
  /**
   * Set while a start or a volume operation runs: a resume that its own commands cause is counted, and left to it (or
   * the next call) to check, rather than waited on, since the check would queue behind the operation itself.
   */
  readonly #volumeOp = new AsyncLocalStorage<true>();
  /** Set while the mounts are checked after a resume: a resume their own commands cause doesn't start another check. */
  readonly #mountOp = new AsyncLocalStorage<true>();
  /** That check, shared by every call that resumed the VM at once. */
  #mountsCheck?: Promise<void>;
  /** The resume count when that check started: a caller that joins it later knows what it covers. */
  #mountsCheckFrom = 0;
  /** VMs a start launched and could neither record nor end: each later start and destroy() tries to end them. */
  readonly #unrecorded = new Set<string>();
  /** A resume happened and its mounts haven't been checked since (the volume check before it can fail first). */
  #mountsDue = false;
  /** Resumes seen, so a mount check knows whether another resume came while it ran. */
  #resumeCount = 0;
  /** A resume's checks, the volumes then the mounts, from the resume until both are done: calls wait for them. */
  #resumeCheck?: Promise<void>;
  /**
   * Mount paths that were mounted, then could not be mounted again after a resume. Calls fail while any is here (each
   * tries the mount again first), so none reaches the VM's own directory where the bucket should be. A start, which
   * mounts everything again, or an unmount clears it.
   */
  readonly #lost = new Set<string>();

  constructor(options: LambdaMicrovmSandboxOptions) {
    super({
      ...options,
      name: 'LambdaMicrovmSandbox',
      processes: new LambdaMicrovmProcessManager({ defaultTimeout: options.timeout }),
    });
    this.id = options.id ?? `lambda-microvm-${crypto.randomUUID()}`;
    const lifetime = seconds('maximumDurationInSeconds', options.maximumDurationInSeconds, MAX_LIFETIME_SECONDS);
    this.opts = { ...options, maximumDurationInSeconds: lifetime };
    this.idle = resolveIdlePolicy(options.idlePolicy, lifetime);
    this.ownsClient = !options.client;
    this.client =
      options.client ?? new LambdaMicrovmsClient({ region: options.region, maxAttempts: 10, retryMode: 'adaptive' });
    this.registry =
      options.registry ??
      (options.storage
        ? registryForStorage(options.storage, () =>
            this.logger.warn(
              `Sandbox ${this.id}: storage ${options.storage!.id} keeps threadState in memory, so other processes do not find this sandbox's MicroVM`,
            ),
          )
        : processRegistry);
    if (options.volumes && this.idle.autoResumeEnabled) {
      throw this.#autoResumeError('volumes');
    }
    if (options.volumes) {
      this.#volumes = new S3FilesVolumes({
        volumes: options.volumes,
        credentials: options.volumeCredentials,
        region: () => this.client.config.region(),
        idleMs: (this.idle.maxIdleDurationSeconds ?? DEFAULT_MAX_IDLE_SECONDS) * 1000,
        reserved: () => [...this.mounts.entries.keys()],
        logger: { debug: (m, ...a) => this.logger.debug(m, ...a), warn: (m, ...a) => this.logger.warn(m, ...a) },
      });
    }
  }

  /** The VM's wall-clock lifetime in seconds (see {@link LambdaMicrovmSandboxOptions.maximumDurationInSeconds}). */
  get maximumDurationInSeconds(): number {
    return this.opts.maximumDurationInSeconds;
  }

  /** The idle policy sent with RunMicrovm, defaults filled in (see {@link LambdaMicrovmSandboxOptions.idlePolicy}). */
  get idlePolicy(): IdlePolicy {
    return { ...this.idle };
  }

  /** @internal The longest one file transfer may take, when the caller set it. */
  get fileTransferTimeoutMs(): number | undefined {
    return this.opts.fileTransferTimeoutMs;
  }

  /**
   * A sibling sandbox with this one's configuration (image, roles, network, idle policy, registry, the client when one
   * was given) and per-instance overrides. No I/O: the clone finds or starts its VM on its own `start()`.
   *
   * `idleTimeoutMinutes` sets the clone's idle time before AWS suspends its VM (`idlePolicy.maxIdleDurationSeconds`),
   * up to the same 8-hour maximum; its lifetime stays as configured. `sandboxId` is ignored: a sandbox finds its VM by
   * logical `id` through the registry. Checkpoint options are ignored: Lambda MicroVMs has no named checkpoints.
   */
  clone(options: SandboxCloneOptions = {}): LambdaMicrovmSandbox {
    const { id: _id, ...base } = this.opts;
    return new LambdaMicrovmSandbox({
      ...base,
      registry: this.registry,
      ...(options.id !== undefined && { id: options.id }),
      ...(options.env !== undefined && { env: options.env }),
      ...(options.workingDirectory !== undefined && { workingDirectory: options.workingDirectory }),
      ...(options.idleTimeoutMinutes !== undefined && {
        idlePolicy: { ...base.idlePolicy, maxIdleDurationSeconds: options.idleTimeoutMinutes * 60 },
      }),
    });
  }

  /**
   * @internal The running VM's sandboxd. Starts the sandbox when it is not running, and renews the volumes' credentials
   * when they are due.
   */
  async endpoint(): Promise<Endpoint> {
    for (;;) {
      if (!this._endpoint || this.status !== 'running') await this.ensureRunning();
      const endpoint = this._endpoint;
      if (!endpoint) throw new SandboxNotReadyError(this.id);
      // A mount lost at a resume: tried again before the call, which fails while it stays lost. A call that comes while
      // the check after a resume is still running waits for it too, rather than use a path that isn't mounted yet.
      // A volume operation's own commands don't wait on a resume's checks, which wait on the volumes.
      const resumeCheck = this.#volumeOp.getStore() ? undefined : this.#resumeCheck;
      const mountsDue = this.#mountsDue && !this.#volumeOp.getStore();
      if (!this.#mountOp.getStore() && (this.#lost.size || this.#mountsCheck || resumeCheck || mountsDue)) {
        // Its failure is the resuming call's to report: this call tries the mounts again below and fails on its own.
        await resumeCheck?.catch(() => {});
        await this.#checkMounts();
        // A stop or a start while it waited: resolve the VM in use now, as after the volume check below.
        if (this._endpoint !== endpoint) continue;
      }
      if (!this.#volumes || this.#volumeOp.getStore()) return endpoint;
      if (!this.#volumesDue && this.#volumes.renewDue) {
        // A renewal that fails leaves the mounts on their current credentials until the next call tries again.
        await this.#volumeOp
          .run(true, () => this.#volumes!.renew(this.mountContext(endpoint).run))
          .catch(e => this.logger.warn(`Sandbox ${this.id}: could not renew the volume credentials`, e));
      }
      // A failed apply, or a resume during a volume operation (this renewal's too), is checked before the call.
      await this.#checkVolumes(endpoint);
      // A resume during that renewal or apply left the workspace mounts due, unchecked inside the volume operation:
      // checked now that it is done, so the call never reaches a path whose mount the suspend lost.
      if (this.#mountsDue && !this.#mountOp.getStore() && this._endpoint === endpoint) await this.#checkMounts();
      // A stop and a start while that ran replaced the VM: the call goes to the one in use now, checked the same way.
      if (this._endpoint === endpoint) return endpoint;
    }
  }

  /** The VM's id while this instance is running; `undefined` before `start()` and after `stop()` or `destroy()`. */
  get microvmId(): string | undefined {
    return this._endpoint?.target.microvmId;
  }

  /**
   * The VM's own disk, through sandboxd. Relative paths resolve under `workingDirectory`, where commands run, so a file
   * an agent writes as `hello.js` is the one `node hello.js` finds. Without a `workingDirectory` they resolve under `/`.
   */
  get filesystem(): LambdaMicrovmFilesystem {
    this._filesystem ??= new LambdaMicrovmFilesystem({ sandbox: this, basePath: this.workingDirectory });
    return this._filesystem;
  }

  /**
   * Start: use the VM registered for this id (resumed if suspended) or launch one, and report which. The outcome is
   * decided here rather than by Mastra's find/connect/create orchestration, because a launch that loses the registry
   * race to another process ends its own VM and connects to the winner's: that start is `'connected'`, not `'created'`.
   */
  override async start(options?: SandboxStartOptions): Promise<SandboxStartResult> {
    // A resume while starting (the VM suspended between lookup and the status check) leaves the volumes to this start.
    return this.#volumeOp.run(true, () => this.#start(options));
  }

  async #start(options?: SandboxStartOptions): Promise<SandboxStartResult> {
    const signal = options?.abortSignal;
    if (this.idle.autoResumeEnabled && this.mounts.entries.size) throw this.#autoResumeError('workspace mounts');
    // One that still can't be ended stays for the next try: it doesn't hold up this start.
    await this.#endUnrecorded();
    const { record, ended } = await this.lookup();
    let outcome: SandboxStartOutcome;
    // A registered VM whose sandboxd is older than this package's is ended in adopt, and a new one is launched.
    if (record && (await this.adopt(record, signal, { replaceOlder: true }))) outcome = 'connected';
    else outcome = await this.launch(signal, record?.microvmId ?? ended);
    // Before any volume is applied to it: a VM launched elsewhere with auto-resume on can't be used with them.
    let checked: string | undefined;
    if (outcome === 'connected' && this._endpoint) checked = await this.#refuseAutoResumeVm(this._endpoint);
    let applied = false;
    if (outcome === 'connected' && this.#volumes && this.opts.replaceVmOnVolumeRemoval && this._endpoint) {
      const vm = this._endpoint.target.microvmId;
      try {
        await this.#applyVolumes(this._endpoint, { onRemoval: 'throw' });
        applied = true;
      } catch (e) {
        if (!(e instanceof VolumesRemovedError)) throw e;
        this.logger.warn(
          `Sandbox ${this.id}: ${e.paths.join(', ')} no longer listed as mounted on MicroVM ${vm}; ending it and starting a new one`,
        );
        await this.terminate(vm);
        // Its handles end now (137): a launch that fails below would otherwise leave them paused, with no record left.
        this.processes.vmEnded(vm, 'it held a volume no longer listed');
        await this.registry.delete(this.id, vm);
        this._endpoint = undefined;
        this.#volumes.reset();
        // A launch that loses the registry race adopts another process's VM: the apply below checks it the same way,
        // ending it (and failing this start) if it holds a removed volume too.
        outcome = await this.launch(signal, vm);
      }
    }
    // The readers are this start's now: a failed stop's pending state read no longer settles them. A start that failed
    // before this leaves that read to settle them.
    this.#lifecycle++;
    this.processes.resumeReaders();
    const endpoint = this._endpoint;
    if (!endpoint) throw new SandboxNotReadyError(this.id);
    // Again if the VM changed since (replaced for a removed volume, then another process's adopted).
    if (outcome === 'connected' && checked !== endpoint.target.microvmId) await this.#refuseAutoResumeVm(endpoint);
    // Every start (a new VM, a resume, another process's VM) checks the mounts again: the base class mounts the pending
    // ones once this returns, and each mount() finds a live one in place or mounts it again (a suspend can leave a
    // FUSE or S3 Files mount stale). Commands go to the endpoint directly: the sandbox is not 'running' until this returns.
    if (outcome === 'connected') {
      await this.reconcileMountsOn(endpoint, [...this.mounts.entries.keys()]).catch(e =>
        this.logger.debug(`Sandbox ${this.id}: mount reconciliation failed (non-fatal)`, e),
      );
    } else {
      this.#volumes?.reset();
    }
    this.mountsToPending();
    // Volumes are mounted before onStart and the first command, which may need them; one that fails fails the start.
    // A new VM holds no volume (its record, if any, is not its own): nothing to refuse there.
    if (!applied) await this.#applyVolumes(endpoint, outcome === 'created' ? { onRemoval: 'unmount' } : undefined);
    return { outcome };
  }

  /** Whether the volumes need applying before the next call: the last apply failed, or a resume came after it. */
  get #volumesDue(): boolean {
    return !!this.#volumes && (this.#applyFailed || this.#appliedAt < this.#resumes);
  }

  /**
   * Apply the volumes on this endpoint. One that fails leaves them due, so the next call tries again; one that succeeds
   * covers the resumes seen before it began (one during it leaves them due). With `replaceVmOnVolumeRemoval`, an apply
   * that finds a volume removed from a running VM (not at a start, which launches a new one itself) ends the VM.
   */
  async #applyVolumes(
    endpoint: Endpoint,
    options?: { onRemoval?: 'unmount' | 'throw' | 'end' },
  ): Promise<{ removed: string[] }> {
    if (!this.#volumes) return { removed: [] };
    const resumes = this.#resumes;
    const onRemoval = options?.onRemoval ?? (this.opts.replaceVmOnVolumeRemoval ? 'end' : 'unmount');
    const refuseRemoval = onRemoval !== 'unmount';
    try {
      const r = await this.#volumeOp.run(true, () =>
        this.#volumes!.apply(this.mountContext(endpoint).run, { refuseRemoval }),
      );
      // An apply to a VM the sandbox has since replaced (or forgotten) says nothing about the one it uses now.
      if (this.#current(endpoint)) {
        this.#applyFailed = false;
        this.#appliedAt = Math.max(this.#appliedAt, resumes);
      }
      return r;
    } catch (e) {
      if (this.#current(endpoint)) this.#applyFailed = true;
      if (e instanceof VolumesRemovedError && onRemoval === 'end') await this.#endForRemovedVolumes(endpoint, e);
      throw e;
    }
  }

  /**
   * Apply the volumes until no resume or failure leaves them due, once for every call waiting: a call that resumed the
   * VM, or found it resumed since the last apply, is sent only after. Returns the paths the applies it waited for unmounted.
   */
  async #checkVolumes(endpoint: Endpoint): Promise<string[]> {
    const removed: string[] = [];
    // Ends once `endpoint` is no longer the VM in use (replaced, or stopped): its volumes are no one's concern then.
    while (this.#volumesDue && this.#current(endpoint)) {
      const under = this.#checking;
      // A check for a VM since replaced is neither joined nor waited for: its outcome says nothing about this VM, and it
      // records nothing once its VM is no longer current (#applyVolumes), ending after the apply it is in. This VM gets
      // its own check, which the calls on it share.
      if (!under || under.endpoint !== endpoint) {
        const done: Promise<string[]> = (async () => {
          const paths: string[] = [];
          while (this.#volumesDue && this.#current(endpoint))
            paths.push(...(await this.#applyVolumes(endpoint)).removed);
          return paths;
        })().finally(() => {
          if (this.#checking?.done === done) this.#checking = undefined;
        });
        this.#checking = { endpoint, done };
      }
      for (const p of await this.#checking!.done) if (!removed.includes(p)) removed.push(p);
    }
    return removed;
  }

  /** Whether `endpoint` is the VM this sandbox uses (or is starting with, before it records one). */
  #current(endpoint: Endpoint): boolean {
    return !this._endpoint || this._endpoint === endpoint;
  }

  /** The VM still holds a volume no longer listed: end it, so no process in it can use the volume again. */
  async #endForRemovedVolumes(endpoint: Endpoint, e: VolumesRemovedError): Promise<void> {
    const vm = endpoint.target.microvmId;
    this.logger.warn(
      `Sandbox ${this.id}: ${e.paths.join(', ')} no longer listed as mounted on MicroVM ${vm}; ending it`,
    );
    if (this._endpoint === endpoint) {
      this._endpoint = undefined;
      this.status = 'stopped';
      this.mountsToPending();
      this.#volumes?.reset();
    }
    // Forgotten in the registry only once ended: one that could not be ended is found and ended by the next start.
    try {
      await this.terminate(vm);
    } catch (err) {
      this.logger.warn(`Sandbox ${this.id}: could not end MicroVM ${vm}; the next start ends it`, err);
      return;
    }
    this.processes.vmEnded(vm, 'it held a volume no longer listed');
    await this.registry.delete(this.id, vm).catch(() => {});
  }

  /**
   * A request found the VM suspended and resumed it: count the resume, and check the volumes before the request is sent
   * again (a mount's tunnel may not have survived the suspend). A resume that a start or volume operation's own command
   * caused is only counted: the next call checks.
   */
  async #afterResume(endpoint: Endpoint): Promise<void> {
    this.#mountsDue = true;
    this.#resumeCount++;
    if (this.#volumes) this.#resumes++;
    // Inside a start or a volume operation (its own command resumed the VM): the mounts are left due, for the next call
    // to check once the operation is done. Waiting for a mount repair here could wait on that very operation.
    if (this.#volumeOp.getStore()) return;
    if (!this.#volumes) return this.#checkMounts();
    // Calls are held for the mount check from the resume on, not only once the volumes are checked: one that came
    // meanwhile would otherwise find the volume check done and the mount check not yet started, and go on to a path
    // that may not be mounted.
    const check = (async () => {
      await this.#checkVolumes(endpoint);
      await this.#checkMounts();
    })();
    this.#resumeCheck = check;
    try {
      await check;
    } finally {
      if (this.#resumeCheck === check) this.#resumeCheck = undefined;
    }
  }

  /**
   * After a resume a call made (the idle policy had suspended the VM): the FUSE mounts are checked before the call goes
   * on, as at a start, since a suspend can leave one stale. A live mount costs a few commands; a stale or lost one is
   * mounted again, so the call never reaches the VM's own directory where the mount should be.
   */
  async #checkMounts(): Promise<void> {
    // A start mounts them itself once it is running (they are pending again by then): checking here, inside the start's
    // own requests, would wait on that start.
    if (this.#mountOp.getStore() || this.status === 'starting') return;
    // A resume while the check runs (its own commands can cause one) may leave the mounts stale again: check again then.
    for (let round = 0; ; round++) {
      // The count the check (perhaps one already running, joined here) started from, not this call's.
      const from = await this.#checkMountsOnce();
      if (this.#resumeCount === from) {
        this.#mountsDue = false;
        break;
      }
      if (round >= 2) {
        // Fail closed: no check finished without a resume during it, so the mounts are not known to be in place.
        throw new SandboxError(
          `Sandbox ${this.id}: the VM resumed again during every mount check; not sending the call until a check completes`,
          'MOUNT_LOST',
          { paths: [...this.mounts.entries.keys()] },
        );
      }
    }
    // Fail closed: a path whose mount is gone would otherwise be the VM's own directory, and a write there would never
    // reach the bucket.
    if (this.#lost.size) {
      const paths = [...this.#lost];
      const reasons = paths.map(p => `${p}: ${this.mounts.get(p)?.error ?? 'not mounted'}`).join('; ');
      throw new SandboxError(
        `Sandbox ${this.id}: could not mount ${paths.join(', ')} again after the VM resumed (${reasons}). Calls fail until it is mounted again, which each call tries first.`,
        'MOUNT_LOST',
        { paths },
      );
    }
  }

  /** One check of the mounted (or lost) paths, shared by every call waiting on it. Returns the resume count it started at. */
  async #checkMountsOnce(): Promise<number> {
    const toCheck = [...this.mounts.entries]
      .filter(([path, e]) => e.state === 'mounted' || this.#lost.has(path))
      .map(([path]) => path);
    if (!toCheck.length && !this.#mountsCheck) return this.#resumeCount;
    if (!this.#mountsCheck) this.#mountsCheckFrom = this.#resumeCount;
    const from = this.#mountsCheckFrom;
    this.#mountsCheck ??= this.#mountOp
      .run(true, async () => {
        for (const path of toCheck) this.mounts.set(path, { state: 'pending', error: undefined });
        await this.mounts.processPending();
        for (const path of toCheck) {
          if (this.mounts.get(path)?.state === 'mounted') this.#lost.delete(path);
          else this.#lost.add(path);
        }
      })
      .finally(() => (this.#mountsCheck = undefined));
    await this.#mountsCheck;
    return from;
  }

  /** Mounts this instance made, or that failed, are tried again at the next start. */
  private mountsToPending(): void {
    this.#lost.clear();
    this.#mountsDue = false;
    for (const [path, entry] of this.mounts.entries) {
      if (entry.state === 'mounted' || entry.state === 'mounting' || entry.state === 'error') {
        this.mounts.set(path, { state: 'pending', error: undefined });
      }
    }
  }

  /**
   * Mount what `volumes` lists now that is not mounted, and renew the credentials; volumes no longer listed are
   * unmounted and their paths returned. For volumes given as a function, which the sandbox otherwise reads only at
   * start and resume: a host calls this when the list may have changed (before each agent run, say). With
   * `replaceVmOnVolumeRemoval`, a removed volume ends the VM instead and this throws {@link VolumesRemovedError}.
   */
  async refreshVolumes(): Promise<{ removed: string[] }> {
    if (!this.#volumes) return { removed: [] };
    // Not through endpoint(): its own check (after a failed apply) or renewal would only repeat what this apply does.
    if (!this._endpoint || this.status !== 'running') await this.ensureRunning();
    const endpoint = this._endpoint;
    if (!endpoint) throw new SandboxNotReadyError(this.id);
    const { removed } = await this.#applyVolumes(endpoint);
    // A resume during this apply (its own commands found the VM suspended) is checked before returning, and what that
    // check unmounts is reported too.
    for (const p of await this.#checkVolumes(endpoint)) if (!removed.includes(p)) removed.push(p);
    return { removed };
  }

  /**
   * The registered VM, when it is alive and on this sandbox's image. One that ended is forgotten; one alive on another
   * image (or an older pinned version) is ended and forgotten, so this start launches one on the right image.
   */
  private async lookup(): Promise<{ record?: MicrovmRecord; ended?: string }> {
    const record = await this.registry.get(this.id);
    if (!record) return {};
    const vm = await this.describe(record.microvmId);
    const alive =
      vm.state === 'RUNNING' || vm.state === 'SUSPENDED' || vm.state === 'SUSPENDING' || vm.state === 'PENDING';
    if (alive && this.current(vm)) return { record };
    if (alive) await this.terminate(record.microvmId);
    this.processes.vmEnded(record.microvmId, alive ? 'it was on another image, so it was ended' : 'the VM had ended');
    await this.registry.delete(this.id, record.microvmId);
    return { ended: record.microvmId };
  }

  /**
   * Whether a VM is good to use: on the image this sandbox would launch, and on its pinned version or a newer one (any
   * version when none is pinned, or when the VM reports none). A newer one is kept, not ended: after a deploy, a process
   * still on the old version shares the id's VM with the new ones until it rolls, rather than each ending the other's.
   */
  private current(vm: { imageArn?: string; imageVersion?: string }): boolean {
    if (this.opts.image.startsWith('arn:') && vm.imageArn && vm.imageArn !== this.opts.image) return false;
    if (!this.opts.imageVersion || !vm.imageVersion) return true;
    return compareVersions(vm.imageVersion, this.opts.imageVersion) >= 0;
  }

  /**
   * @internal Run `fn` against the running VM; when it finds the VM ended, start a new one and run `fn` once more. For
   * calls that start work (a spawn, a file operation), never for one already under way: a process the end cut stays
   * cut. Each call gets its own one retry, so calls in flight together when the VM ends are all retried.
   */
  async retryOnDead<T>(
    fn: (endpoint: Endpoint) => Promise<T>,
    {
      onceOnly = false,
    }: { /** The call must not run twice: not retried when the VM may have taken it first. */ onceOnly?: boolean } = {},
  ): Promise<T> {
    try {
      return await fn(await this.endpoint());
    } catch (e) {
      if (!(e instanceof MicrovmGoneError) || (onceOnly && e.requestMaybeDelivered)) throw e;
      return fn(await this.endpoint());
    }
  }

  /** An endpoint that forgets its VM when AWS says the VM ended, and ends it when it stops answering. */
  private endpointFor(record: MicrovmRecord): Endpoint {
    const endpoint: Endpoint = new Endpoint(
      this.client,
      record,
      () => this.forget(record),
      () => this.#afterResume(endpoint),
      {
        afterMs: this.opts.unresponsiveTimeoutMs ?? DEFAULT_UNRESPONSIVE_MS,
        end: silentMs => this.#endUnresponsive(record.microvmId, silentMs),
      },
    );
    return endpoint;
  }

  /**
   * The VM answered no request for `unresponsiveTimeoutMs` while AWS reported it RUNNING: end it and the process handles
   * on it (137). The endpoint then reports it gone, which forgets it here and in the registry, so the next call starts a
   * new one. Throws when it could not be ended: it is not forgotten, and the next unanswered request tries again.
   */
  async #endUnresponsive(vm: string, silentMs: number): Promise<void> {
    this.logger.warn(
      `Sandbox ${this.id}: MicroVM ${vm} answered no request for ${Math.round(silentMs / 1000)} s while AWS reported it running; ending it`,
    );
    await this.terminate(vm);
    this.processes.vmEnded(vm, 'it stopped answering, so it was ended');
  }

  /** The VM ended: drop it here and in the registry, so the next call starts a new one rather than failing again. */
  private forget(record: MicrovmRecord): void {
    if (this._endpoint?.target.microvmId === record.microvmId) {
      this._endpoint = undefined;
      this.status = 'stopped';
      this.mountsToPending();
      this.#volumes?.reset();
    }
    void this.registry.delete(this.id, record.microvmId).catch(() => {});
  }

  /**
   * Connect to a registered VM. Returns false, having ended and forgotten the VM, when `replaceOlder` is set and the
   * VM's sandboxd speaks an older protocol than this package (an image built before an upgrade): the caller launches
   * a new VM, which runs the image as it is now. A VM whose sandboxd is newer is left alone, as a process on a newer
   * package may be using it, and the start fails until this one is upgraded too.
   */
  private async adopt(record: MicrovmRecord, signal?: AbortSignal, { replaceOlder = false } = {}): Promise<boolean> {
    const endpoint = this.endpointFor(record);
    try {
      await endpoint.resumeIfSuspended(signal);
      await this.untilAnswering(endpoint, signal);
    } catch (e) {
      if (replaceOlder && e instanceof ProtocolMismatchError && e.protocol < SANDBOXD_PROTOCOL) {
        this.logger.warn(`${e.message} Ending MicroVM ${record.microvmId} and starting a new one.`);
        await this.terminate(record.microvmId);
        this.processes.vmEnded(record.microvmId, 'its sandboxd was older than this package, so it was ended');
        await this.registry.delete(this.id, record.microvmId);
        return false;
      }
      // Ended between lookup and connect: forget it, so the next start creates a fresh VM rather than failing again.
      if (e instanceof MicrovmGoneError) await this.registry.delete(this.id, record.microvmId);
      throw e;
    }
    this._endpoint = endpoint;
    this._createdAt ??= new Date();
    return true;
  }

  /**
   * Launch a VM for this id, after the VM `after` (the one it replaces, if any). The clientToken is derived from the id,
   * `after` and the options, so processes starting the same id at once get the same VM from AWS. AWS answers a token it
   * has seen with the VM it launched then, which may have ended since (an id used again after destroy()): the next
   * token is then derived from that VM, and processes on the same chain meet on the first VM still running.
   */
  private async launch(signal?: AbortSignal, after?: string): Promise<SandboxStartOutcome> {
    signal?.throwIfAborted();
    if (this.idle.autoResumeEnabled) {
      this.logger.warn(
        `Sandbox ${this.id}: idlePolicy.autoResumeEnabled is on, so any request to the VM's endpoint resumes it, including a process handle's output poll after stop()`,
      );
    }
    const region = await this.client.config.region();
    const input = {
      imageIdentifier: this.opts.image,
      imageVersion: this.opts.imageVersion,
      executionRoleArn: this.opts.executionRoleArn,
      ingressNetworkConnectors: this.opts.ingressNetworkConnectors ?? [
        `arn:aws:lambda:${region}:aws:network-connector:aws-network-connector:HTTP_INGRESS`,
      ],
      egressNetworkConnectors: this.opts.egressNetworkConnectors,
      idlePolicy: this.idle,
      maximumDurationInSeconds: this.opts.maximumDurationInSeconds,
      logging: this.opts.logging,
    };
    const namespace = await namespaceOf(this.registry);
    const tokenAfter = (vm: string | undefined) =>
      crypto
        .createHash('sha256')
        .update(JSON.stringify([namespace, this.id, vm ?? null, input]))
        .digest('hex');
    let token = tokenAfter(after);
    let r;
    for (let hop = 0; ; hop++) {
      r = await this.client.send(new RunMicrovmCommand({ ...input, clientToken: token })).catch((e: unknown) => {
        throw errorName(e) === 'ValidationException' && /clientToken/.test(errorMessage(e))
          ? new SandboxError(
              `Sandbox ${this.id}: AWS refused the launch: its clientToken was used before with other options (${errorMessage(e)})`,
              'MICROVM_LAUNCH_TOKEN',
            )
          : e;
      });
      if (!r.microvmId) break;
      // A state that can't be read counts as running: the VM is recorded below, and the readiness check ends it if not.
      const state = await this.describe(r.microvmId).then(
        d => d.state,
        () => undefined,
      );
      if (state === undefined || !ENDED.has(state)) break;
      if (hop > LAUNCH_TOKEN_HOPS) throw new Error(`Sandbox ${this.id}: every launch ended before it could be used`);
      // Past the hops: a token of its own, and the registry alone settles a race.
      token = hop < LAUNCH_TOKEN_HOPS ? tokenAfter(r.microvmId) : crypto.randomUUID();
    }
    if (!r.microvmId || !r.endpoint) throw new Error('RunMicrovm returned no MicroVM id or endpoint');
    const record: MicrovmRecord = { microvmId: r.microvmId, endpoint: r.endpoint };
    // Another process started one for this id at the same moment: end this one, use that one.
    let recordedOurs: boolean;
    try {
      recordedOurs = await this.registry.put(this.id, record);
    } catch (e) {
      // Another start may have the same VM (the same token): what the registry names decides, not this failed write.
      const recorded = await this.registry.get(this.id).then(
        r => ({ r }),
        () => undefined,
      );
      if (recorded?.r?.microvmId === r.microvmId) {
        await this.adopt(recorded.r, signal);
        return 'connected';
      }
      // Recorded for no one, or for another VM: this one runs unseen unless it is ended now.
      if (
        recorded &&
        (await this.terminate(r.microvmId).then(
          () => true,
          () => false,
        ))
      )
        throw e;
      // Not ended, or the registry can't say whose it is: kept, and the next start or destroy() ends it unless the
      // registry names it by then.
      this.#unrecorded.add(r.microvmId);
      this.logger.error(
        `Sandbox ${this.id}: could not record MicroVM ${r.microvmId}, nor end it; it runs until ended (at most maximumDurationInSeconds). The next start or destroy() tries to end it again.`,
      );
      throw new SandboxError(
        `Sandbox ${this.id}: could not record MicroVM ${r.microvmId} in the registry (${errorMessage(e)}), nor end it. End it with TerminateMicrovm if it is still running.`,
        'MICROVM_UNRECORDED',
        { microvmId: r.microvmId },
      );
    }
    if (!recordedOurs) {
      const recorded = await this.registry.get(this.id).catch((e: unknown) => {
        // Whose VM won is unknown: this one is kept, and ended at the next start or destroy() unless recorded by then.
        this.#unrecorded.add(record.microvmId);
        throw e;
      });
      // The same VM: another process launched it with the same token and recorded it first.
      if (recorded?.microvmId === r.microvmId) {
        await this.adopt(recorded, signal);
        return 'connected';
      }
      return this.yieldTo(r.microvmId, signal, recorded);
    }
    const endpoint = this.endpointFor(record);
    try {
      await this.untilAnswering(endpoint, signal);
    } catch (e) {
      // A VM that never became usable is ended and forgotten, so the next start launches a fresh one rather than
      // waiting on this one again.
      await this.#endAndForget(r.microvmId);
      throw e;
    }
    // Read the record again now the VM answers: with a registry that has no insert-if-absent (storage), two processes
    // can each write theirs before reading the other's. The VM no longer recorded is the one that lost.
    const recorded = await this.registry.get(this.id);
    if (recorded && recorded.microvmId !== r.microvmId) return this.yieldTo(r.microvmId, signal, recorded);
    this._endpoint = endpoint;
    this._createdAt = new Date();
    return 'created';
  }

  /**
   * End a VM this start launched and could not use, and forget it only once it is ended: one that could not be ended
   * stays recorded, so the next start finds it (and ends or uses it) rather than launching another beside it.
   */
  async #endAndForget(microvmId: string): Promise<void> {
    try {
      await this.terminate(microvmId);
    } catch (err) {
      this.logger.warn(`Sandbox ${this.id}: could not end MicroVM ${microvmId}; the next start finds it again`, err);
      return;
    }
    await this.registry.delete(this.id, microvmId).catch(() => {});
  }

  /**
   * A VM another process launched with auto-resume on: AWS would resume it unseen, skipping the checks after a resume,
   * so a sandbox with volumes or workspace mounts can't use it. Returns the VM checked.
   */
  async #refuseAutoResumeVm(endpoint: Endpoint): Promise<string> {
    const vm = endpoint.target.microvmId;
    if ((this.#volumes || this.mounts.entries.size) && (await this.describe(vm)).autoResume) {
      throw this.#autoResumeError(this.#volumes ? 'volumes' : 'workspace mounts', vm);
    }
    return vm;
  }

  #autoResumeError(what: string, vm?: string): Error {
    return new Error(
      `Sandbox ${this.id}: ${vm ? `MicroVM ${vm} has` : 'idlePolicy has'} autoResumeEnabled on, which can't be used with ${what}: AWS would resume the VM without the sandbox checking them`,
    );
  }

  /**
   * End the VMs a start could neither record nor end; one that still can't be ended is kept for the next try, and
   * returned.
   */
  async #endUnrecorded(): Promise<string[]> {
    for (const vm of [...this.#unrecorded]) {
      try {
        // Recorded since (by another start with the same launch token, or a write that landed after all): not ended.
        if ((await this.registry.get(this.id))?.microvmId !== vm) await this.terminate(vm);
        this.#unrecorded.delete(vm);
      } catch (err) {
        this.logger.warn(`Sandbox ${this.id}: still could not end unrecorded MicroVM ${vm}`, err);
      }
    }
    return [...this.#unrecorded];
  }

  /** This start's VM lost the registry to another process's: end it and connect to the one recorded. */
  private async yieldTo(ours: string, signal?: AbortSignal, recorded?: MicrovmRecord): Promise<SandboxStartOutcome> {
    await this.terminate(ours).catch(err => {
      // No record names it: kept, so the next start or destroy() tries to end it again.
      this.#unrecorded.add(ours);
      this.logger.warn(
        `Sandbox ${this.id}: could not end MicroVM ${ours}, which lost a start race; tries again later`,
        err,
      );
    });
    const theirs = recorded ?? (await this.registry.get(this.id));
    if (!theirs) throw new Error(`Sandbox ${this.id}: lost a start race and found no VM`);
    await this.adopt(theirs, signal);
    return 'connected';
  }

  /** Wait for AWS to report RUNNING and sandboxd to answer /v1/status with this package's protocol. */
  private async untilAnswering(endpoint: Endpoint, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + READY_WAIT_MS;
    for (;;) {
      signal?.throwIfAborted();
      const state = await this.state(endpoint.target.microvmId);
      if (Date.now() > deadline) {
        throw new Error(
          `Sandbox ${this.id}: MicroVM ${endpoint.target.microvmId} did not answer within ${READY_WAIT_MS / 1000} s`,
        );
      }
      // Suspended since the resume check: a stop() just before this start (SuspendMicrovm returns before GetMicrovm
      // shows it), or the idle policy. Resume it and look again.
      if (state === 'SUSPENDING' || state === 'SUSPENDED') {
        await endpoint.resumeIfSuspended(signal);
        continue;
      }
      if (state !== 'RUNNING' && state !== 'PENDING') throw new MicrovmGoneError(endpoint.target.microvmId, state);
      if (state === 'RUNNING') {
        let status: { protocol?: number } | undefined;
        try {
          status = await endpoint.json<{ protocol?: number }>('/v1/status', { timeoutMs: 5_000, signal });
        } catch (e) {
          if (signal?.aborted) throw e;
          // A protocol 2 sandboxd answers nothing, its protocol included, without the key it took from the run hook.
          if (e instanceof SandboxdError && e.code === 'EKEY') status = { protocol: 2 };
        }
        if (status) {
          if (status.protocol !== SANDBOXD_PROTOCOL) {
            throw new ProtocolMismatchError(
              `Sandbox ${this.id}: the image's sandboxd speaks protocol ${status.protocol ?? 'none'}, this @mastra/lambda-microvms speaks ${SANDBOXD_PROTOCOL}. Rebuild the image with the server/sandboxd.mjs of the installed package.`,
              status.protocol ?? 0,
            );
          }
          return;
        }
      }
      await abortable(sleep(POLL_MS), signal);
    }
  }

  private async state(microvmId: string): Promise<string> {
    return (await this.describe(microvmId)).state;
  }

  private async describe(
    microvmId: string,
  ): Promise<{ state: string; imageArn?: string; imageVersion?: string; stateReason?: string; autoResume?: boolean }> {
    try {
      const r = await this.client.send(new GetMicrovmCommand({ microvmIdentifier: microvmId }));
      return {
        state: r.state ?? 'UNKNOWN',
        imageArn: r.imageArn,
        imageVersion: r.imageVersion,
        stateReason: r.stateReason,
        autoResume: r.idlePolicy?.autoResumeEnabled,
      };
    } catch (e) {
      if (errorName(e) === 'ResourceNotFoundException') return { state: 'TERMINATED' };
      throw e;
    }
  }

  /**
   * SuspendMicrovm, once per VM at a time. A VM already suspending, suspended or ending needs nothing; one still
   * starting is waited for; a ConflictException (another transition under way) is waited out by AWS's state.
   */
  /** Suspend the VM; resolves with the state it was found in when it wasn't running (TERMINATED: already gone). */
  private suspend(microvmId: string): Promise<string | undefined> {
    return once(`suspend:${microvmId}`, async () => {
      const deadline = Date.now() + TRANSITION_WAIT_MS;
      for (;;) {
        const { state } = await this.describe(microvmId);
        if (state !== 'RUNNING' && state !== 'PENDING') return state;
        if (state === 'RUNNING') {
          try {
            await this.client.send(new SuspendMicrovmCommand({ microvmIdentifier: microvmId }));
            return undefined;
          } catch (e) {
            const name = errorName(e);
            if (name === 'ResourceNotFoundException') return 'TERMINATED';
            if (name !== 'ConflictException') throw e;
          }
        }
        if (Date.now() > deadline) throw new Error(`MicroVM ${microvmId} could not be suspended (it stayed ${state})`);
        await sleep(POLL_MS);
      }
    });
  }

  /**
   * TerminateMicrovm, once per VM at a time. Gone already, or already ending, counts as done. A ConflictException
   * from a transition under way (such as a suspend) is waited out and the terminate sent again.
   */
  private terminate(microvmId: string): Promise<void> {
    return once(`terminate:${microvmId}`, async () => {
      const deadline = Date.now() + TRANSITION_WAIT_MS;
      for (;;) {
        try {
          await this.client.send(new TerminateMicrovmCommand({ microvmIdentifier: microvmId }));
          return;
        } catch (e) {
          const name = errorName(e);
          if (name === 'ResourceNotFoundException') return;
          if (name !== 'ConflictException') throw e;
        }
        const { state } = await this.describe(microvmId);
        if (state === 'TERMINATING' || state === 'TERMINATED') return;
        if (Date.now() > deadline) throw new Error(`MicroVM ${microvmId} could not be terminated (it stayed ${state})`);
        await sleep(POLL_MS);
      }
    });
  }

  /**
   * Suspend: memory and disk are kept and the next start resumes it, for as long as the idle policy's
   * `suspendedDurationSeconds` and the VM's lifetime allow. Process handles stop polling until then.
   */
  override async stop(): Promise<void> {
    const generation = ++this.#lifecycle;
    const endpoint = this._endpoint;
    const record = endpoint?.target ?? (await this.registry.get(this.id));
    this._endpoint = undefined;
    this.processes.pauseReaders();
    if (!record) return;
    try {
      const found = await this.suspend(record.microvmId);
      // Already gone: its handles end (137), and it is forgotten. A suspended one keeps them paused for the next start.
      if (found === 'TERMINATED' || found === 'TERMINATING') {
        this.processes.vmEnded(record.microvmId, 'the VM had ended when the sandbox stopped');
        await this.registry.delete(this.id, record.microvmId).catch(() => {});
      }
    } catch (e) {
      // Still running after a suspend that failed: the sandbox carries on with it, and its handles read on. GetMicrovm is
      // tried a few times (it never resumes the VM), so one failed read doesn't leave the handles paused.
      let state: string | undefined;
      for (let attempt = 0; attempt < 3 && state === undefined; attempt++) {
        if (attempt) await sleep(stopTiming.retryMs * attempt);
        state = await this.describe(record.microvmId).then(
          d => d.state,
          () => undefined,
        );
      }
      if (state === undefined) void this.#settleAfterFailedStop(record.microvmId, endpoint, generation);
      else this.#settleStopped(record.microvmId, state, endpoint, generation);
      throw e;
    }
  }

  /**
   * After a failed suspend, what AWS says the VM is: RUNNING, the sandbox carries on with it and its handles read on;
   * ended, its handles end (137). Suspended, they stay paused until the next start. A start, stop or destroy meanwhile
   * decides instead.
   */
  #settleStopped(vm: string, state: string, endpoint: Endpoint | undefined, generation: number): void {
    if (generation !== this.#lifecycle || (this._endpoint && this._endpoint !== endpoint)) return;
    if (state === 'RUNNING') {
      this._endpoint ??= endpoint;
      this.processes.resumeReaders();
    } else if (state === 'TERMINATED' || state === 'TERMINATING') {
      this.processes.vmEnded(vm, 'the VM ended while the sandbox was stopping');
    }
  }

  /** The state could not be read after a failed suspend: read it again later (never resuming the VM) and settle then. */
  async #settleAfterFailedStop(vm: string, endpoint: Endpoint | undefined, generation: number): Promise<void> {
    for (const ms of stopTiming.recheckMs) {
      // Unref'd: these checks never keep the host process alive.
      await new Promise<void>(resolve => setTimeout(resolve, ms).unref?.());
      if (generation !== this.#lifecycle) return; // started, stopped or destroyed again meanwhile
      const state = await this.describe(vm).then(
        d => d.state,
        () => undefined,
      );
      if (state !== undefined) return this.#settleStopped(vm, state, endpoint, generation);
    }
  }

  /** End the VM and forget it. Process handles on it end (137). */
  override async destroy(): Promise<void> {
    this.#lifecycle++;
    await this.#endUnrecorded();
    const record = this._endpoint?.target ?? (await this.registry.get(this.id));
    this._endpoint = undefined;
    if (record) {
      await this.terminate(record.microvmId);
      // A registry write that failed may have been made after all: then the unrecorded VM is this one, now ended.
      this.#unrecorded.delete(record.microvmId);
      this.processes.vmEnded(record.microvmId, 'the sandbox was destroyed');
      await this.registry.delete(this.id, record.microvmId);
      // The mounts stay configured: a sandbox reset (`_reset()`) and started again mounts them in its new VM.
      this.mountsToPending();
      this.#volumes?.reset();
    }
    // Not destroyed while one is still running: no registry names it, so only this instance's next destroy (or start)
    // can end it.
    const left = [...this.#unrecorded];
    if (left.length) {
      throw new SandboxError(
        `Sandbox ${this.id}: could not end MicroVM ${left.join(', ')}, which no registry record names. Destroy again, or end it with TerminateMicrovm.`,
        'MICROVM_UNRECORDED',
        { microvmIds: left },
      );
    }
  }

  /** Destroy, then release the AWS client when the sandbox built it (a given client stays the caller's). */
  override async _destroy(): Promise<void> {
    await super._destroy();
    if (this.ownsClient && this.status === 'destroyed') this.client.destroy();
  }

  /**
   * Write files into the VM, creating missing parent directories. Per-file `mode` is not supported. An abort is observed
   * before each file: files already written stay.
   */
  async writeFiles(files: SandboxFileInput[], options?: WriteFilesOptions): Promise<void> {
    assertModesUnsupported(files, 'Lambda MicroVMs');
    const signal = options?.abortSignal;
    for (const file of files) {
      if (signal?.aborted) throw new SandboxAbortError('writeFiles', signal.reason);
      await this.filesystem.writeFile(file.path, file.content);
    }
  }

  override async getInfo(): Promise<SandboxInfo> {
    return {
      id: this.id,
      name: this.name,
      provider: this.provider,
      status: this.status,
      createdAt: this._createdAt ?? new Date(),
      mounts: Array.from(this.mounts.entries).map(([path, entry]) => ({
        path,
        filesystem: entry.filesystem?.provider ?? entry.config?.type ?? 'unknown',
      })),
      metadata: { ...(this.microvmId ? { microvmId: this.microvmId } : {}), image: this.opts.image },
    };
  }

  override getInstructions(): string {
    if (this.opts.instructions !== undefined) return this.opts.instructions;
    const volumes = this.#volumes?.count ?? 0;
    const mounts = [...this.mounts.entries.values()].filter(e => e.state === 'mounted').length;
    return (
      'A Linux virtual machine (AWS Lambda MicroVM). You run as root; commands run in bash.' +
      (volumes > 0 ? ` ${volumes} volume(s) attached.` : '') +
      (mounts > 0 ? ` ${mounts} filesystem(s) mounted via FUSE.` : '')
    );
  }

  // ---------------------------------------------------------------------------
  // Mounting (Mastra's portable mounts, as @mastra/e2b mounts them)
  // ---------------------------------------------------------------------------

  /** Commands run to their end in the VM as root, for mounting. */
  private mountContext(endpoint: Endpoint): MountContext {
    return { run: (command, options) => runInVm(endpoint, command, options), logger: this.logger };
  }

  /**
   * Mount a filesystem at a path in the VM, with the FUSE tool its type needs (s3fs). A tool the
   * image lacks makes the mount `unavailable` rather than failed: the workspace still works through the filesystem's
   * own API, and processes in the VM do not see it.
   */
  async mount(filesystem: WorkspaceFilesystem, mountPath: string): Promise<MountResult> {
    validateMountPath(mountPath);
    // As listed now: a `volumes` function may not have been called yet (before the first start).
    const volume = (await this.#volumes?.currentPaths())?.find(p => overlaps(p, mountPath));
    if (volume) throw new Error(`Invalid mount path: ${mountPath} overlaps the volume at ${volume}.`);
    if (this.idle.autoResumeEnabled) {
      throw this.#autoResumeError('workspace mounts');
    }
    const endpoint = await this.endpoint();
    // The VM in use may be another process's, launched with auto-resume on: its policy, not this sandbox's, decides.
    const vm = endpoint.target.microvmId;
    if ((await this.describe(vm)).autoResume) throw this.#autoResumeError('workspace mounts', vm);
    // Never while a volume apply or renewal runs: its paths could change under this mount. The mount's commands run as
    // part of a volume operation, so a resume they cause doesn't wait on the volume queue this holds.
    if (!this.#volumes) return this.#mountOn(endpoint, filesystem, mountPath);
    return this.#volumes.exclusive(() =>
      this.#volumeOp.run(true, () => this.#mountOn(endpoint, filesystem, mountPath)),
    );
  }

  async #mountOn(endpoint: Endpoint, filesystem: WorkspaceFilesystem, mountPath: string): Promise<MountResult> {
    // And against the volumes applied (or being removed): a `volumes` function can return another list by then.
    const applied = this.#volumes?.paths.find(p => overlaps(p, mountPath));
    if (applied) throw new Error(`Invalid mount path: ${mountPath} overlaps the volume at ${applied}.`);
    const ctx = this.mountContext(endpoint);
    this.logger.debug(`Mounting "${mountPath}"...`);

    // MountManager validates that the config exists before calling mount()
    const config = filesystem.getMountConfig?.() as LambdaMicrovmMountConfig | undefined;
    if (!config) {
      const error = `Filesystem "${filesystem.id}" does not provide a mount config`;
      this.mounts.set(mountPath, { filesystem, state: 'error', error });
      return { success: false, mountPath, error };
    }

    // Already mounted with the same config (a VM this or another process mounted before)?
    const existing = await this.checkExistingMount(ctx, mountPath, config);
    if (existing === 'matching') {
      this.logger.debug(
        `Detected existing mount for ${filesystem.provider} ("${filesystem.id}") at "${mountPath}" with correct config, skipping`,
      );
      // With its filesystem: a direct mount() has no entry yet, and an untracked mount is never checked after a resume.
      this.mounts.set(mountPath, { filesystem, state: 'mounted', config });
      return { success: true, mountPath };
    } else if (existing === 'mismatched') {
      this.logger.debug(`Config mismatch or stale mount at ${mountPath}, unmounting to re-mount...`);
      try {
        await this.unmountOn(ctx, mountPath);
      } catch (error) {
        // The old mount is still there: mounting over it would hide it, not replace it.
        this.mounts.set(mountPath, { filesystem, state: 'error', config, error: String(error) });
        return { success: false, mountPath, error: String(error) };
      }
    }

    this.mounts.set(mountPath, { filesystem, state: 'mounting', config });

    // Refuse to hide files: a mount over a non-empty directory would make them invisible.
    const emptyCheck = await ctx.run(
      `[ -d "${mountPath}" ] && [ "$(ls -A "${mountPath}" 2>/dev/null)" ] && echo "non-empty" || echo "ok"`,
    );
    if (emptyCheck.stdout.trim() === 'non-empty') {
      const error = `Cannot mount at ${mountPath}: directory exists and is not empty. Mounting would hide existing files. Use a different path or empty the directory first.`;
      this.mounts.set(mountPath, { filesystem, state: 'error', config, error });
      return { success: false, mountPath, error };
    }

    const mkdir = await ctx.run(`mkdir -p "${mountPath}"`);
    if (mkdir.exitCode !== 0) {
      const error = `Cannot create ${mountPath}: ${mkdir.stderr || mkdir.stdout}`;
      this.mounts.set(mountPath, { filesystem, state: 'error', config, error });
      return { success: false, mountPath, error };
    }

    try {
      switch (config.type) {
        case 's3':
          await mountS3(mountPath, config as LambdaMicrovmS3MountConfig, ctx);
          break;
        default: {
          const error = `Unsupported mount type: ${(config as FilesystemMountConfig).type}`;
          this.mounts.set(mountPath, { filesystem, state: 'unsupported', config, error });
          await ctx.run(`rmdir "${mountPath}" 2>/dev/null || true`);
          return { success: false, mountPath, error };
        }
      }
    } catch (error) {
      // A mount that attached and then failed its check, and could not be unmounted, is still this sandbox's: its marker
      // lets reconciliation unmount it, and the next mount() here replace it, rather than leave it as someone else's.
      if ((await ctx.run(isMountPointCommand(mountPath)).catch(() => undefined))?.exitCode === 0) {
        await this.writeMarkerFile(ctx, mountPath).catch(() => {});
      }
      await ctx.run(`rmdir "${mountPath}" 2>/dev/null || true`).catch(() => {});
      if (error instanceof MountToolMissingError) {
        this.logger.warn(error.message);
        this.mounts.set(mountPath, { filesystem, state: 'unavailable', config, error: error.message });
        return { success: false, mountPath, error: error.message, unavailable: true };
      }
      this.logger.error(`Error mounting "${filesystem.provider}" (${filesystem.id}) at "${mountPath}":`, error);
      this.mounts.set(mountPath, { filesystem, state: 'error', config, error: String(error) });
      return { success: false, mountPath, error: String(error) };
    }

    this.mounts.set(mountPath, { state: 'mounted', config });
    await this.writeMarkerFile(ctx, mountPath);
    this.logger.debug(`Mounted ${mountPath}`);
    return { success: true, mountPath };
  }

  /** Unmount a filesystem from a path in the VM. */
  async unmount(mountPath: string): Promise<void> {
    validateMountPath(mountPath);
    // Not a volume: one detached here stays recorded as mounted, and writes would land on the VM's own disk.
    // refreshVolumes() removes a volume once `volumes` no longer lists it. A volume only listed, not yet applied, may
    // name a workspace mount's own path: that mount can still be given up, as nothing else is mounted there.
    const refuse = (volume: string | undefined) => {
      if (volume) {
        throw new Error(`Invalid unmount path: ${mountPath} overlaps the volume at ${volume}. Use refreshVolumes().`);
      }
    };
    const applied = () => this.#volumes?.paths.find(p => overlaps(p, mountPath));
    refuse(applied());
    if (!this.mounts.entries.has(mountPath))
      refuse((await this.#volumes?.currentPaths())?.find(p => overlaps(p, mountPath)));
    // Past the lost-mount check (unmounting one is how a caller gives up on it; the guard stays until it is unmounted),
    // and past the volume check: a volume list that a failed check refuses for this very mount must not block it. Its
    // commands too, so one that resumes a suspended VM doesn't run that check either.
    const endpoint = await this.#mountOp.run(true, () => this.#volumeOp.run(true, () => this.endpoint()));
    // The last check and the commands between volume applies, never during one: an apply that mounted a volume here
    // after the check would otherwise be detached by this unmount.
    const unmount = async () => {
      refuse(applied());
      await this.unmountOn(this.mountContext(endpoint), mountPath);
    };
    await this.#mountOp.run(true, () =>
      this.#volumeOp.run(true, () => (this.#volumes ? this.#volumes.exclusive(unmount) : unmount())),
    );
    this.mounts.delete(mountPath);
    this.#lost.delete(mountPath);
  }

  private async unmountOn(ctx: MountContext, mountPath: string): Promise<void> {
    this.logger.debug(`Unmounting ${mountPath}...`);
    // fusermount for FUSE mounts, falling back to umount, then a lazy unmount as a last resort.
    const result = await ctx.run(
      `fusermount -u "${mountPath}" 2>/dev/null || umount "${mountPath}" 2>/dev/null || umount -l "${mountPath}"`,
      { timeoutMs: 30_000 },
    );
    if (result.exitCode !== 0) {
      this.logger.debug(`Unmount warning: ${result.stderr || result.stdout}`);
      // Every attempt failed. One that is no longer mounted counts as done; one still mounted keeps its marker (and
      // the caller its entry), so a later unmount or reconcile finds it again.
      const still = await ctx.run(`grep -Fq -- ${shellQuote(` ${mountPath} `)} /proc/mounts`);
      if (still.exitCode === 0) {
        throw new Error(
          `Could not unmount ${mountPath}: ${(result.stderr || result.stdout).trim() || 'unmount failed'}`,
        );
      }
    }
    await ctx.run(`rm -f "${MARKER_DIR}/${this.mounts.markerFilename(mountPath)}"`);
    // Remove the directory only if empty (rmdir fails on a non-empty one).
    await ctx.run(`rmdir "${mountPath}" 2>/dev/null || true`);
  }

  /**
   * Unmount the FUSE mounts this sandbox made that are not in `expectedMountPaths` (mounts it did not make, which have
   * no marker, are left alone), and clean up orphaned markers and directories from failed mounts.
   */
  async reconcileMounts(expectedMountPaths: string[]): Promise<void> {
    await this.reconcileMountsOn(await this.endpoint(), expectedMountPaths);
  }

  private async reconcileMountsOn(endpoint: Endpoint, expectedMountPaths: string[]): Promise<void> {
    const ctx = this.mountContext(endpoint);
    const mountsResult = await ctx.run(`grep -E 'fuse\\.s3fs' /proc/mounts | awk '{print $2}'`);
    const currentMounts = mountsResult.stdout
      .trim()
      .split('\n')
      .filter(p => p.length > 0);

    const markersResult = await ctx.run(`ls ${MARKER_DIR}/ 2>/dev/null || echo ""`);
    const markerFiles = markersResult.stdout
      .trim()
      .split('\n')
      .filter(f => f.length > 0 && SAFE_MARKER_NAME.test(f));

    // Mount paths → marker filenames, for the mounts this sandbox made.
    const managedMountPaths = new Map<string, string>();
    for (const markerFile of markerFiles) {
      const markerResult = await ctx.run(`cat "${MARKER_DIR}/${markerFile}" 2>/dev/null || echo ""`);
      const parsed = this.mounts.parseMarkerContent(markerResult.stdout.trim());
      if (parsed && SAFE_MOUNT_PATH.test(parsed.path)) managedMountPaths.set(parsed.path, markerFile);
    }

    for (const stalePath of currentMounts.filter(path => !expectedMountPaths.includes(path))) {
      if (managedMountPaths.has(stalePath)) {
        this.logger.debug(`Found stale managed FUSE mount at ${stalePath}, unmounting...`);
        try {
          await this.unmountOn(ctx, stalePath);
        } catch (error) {
          // Its marker stays, so the next reconcile tries again.
          this.logger.warn(`Could not unmount stale FUSE mount at ${stalePath}`, error);
          continue;
        }
        this.mounts.delete(stalePath);
      } else {
        this.logger.debug(`Found external FUSE mount at ${stalePath}, leaving untouched`);
      }
    }

    // Orphaned markers (and their empty directories) from mounts no longer configured. A path still mounted, of any
    // type, is not orphaned: another sandbox on this VM may own it, and its next start finds the mount by its marker.
    const expectedMarkerFiles = new Set(expectedMountPaths.map(p => this.mounts.markerFilename(p)));
    const markerToPath = new Map([...managedMountPaths].map(([path, file]) => [file, path]));
    const mounted = new Set(
      (await ctx.run(`awk '{print $2}' /proc/mounts`)).stdout.split('\n').filter(p => p.length > 0),
    );
    for (const markerFile of markerFiles) {
      if (expectedMarkerFiles.has(markerFile)) continue;
      const mountPath = markerToPath.get(markerFile);
      if (mountPath && (currentMounts.includes(mountPath) || mounted.has(mountPath))) continue;
      await ctx.run(`rm -f "${MARKER_DIR}/${markerFile}" 2>/dev/null || true`);
      if (mountPath) await ctx.run(`rmdir "${mountPath}" 2>/dev/null || true`);
    }
  }

  private async writeMarkerFile(ctx: MountContext, mountPath: string): Promise<void> {
    const markerContent = this.mounts.getMarkerContent(mountPath);
    if (!markerContent) return;
    const markerPath = `${MARKER_DIR}/${this.mounts.markerFilename(mountPath)}`;
    const r = await ctx.run(`mkdir -p ${MARKER_DIR} && cat > ${markerPath}`, { stdin: markerContent });
    // Non-fatal: the marker only lets a later start recognize the mount.
    if (r.exitCode !== 0) this.logger.debug(`Warning: Could not write marker file at ${markerPath}`);
  }

  /**
   * Whether `mountPath` is mounted, and with this config (by its marker). A mount that does not answer (its daemon
   * died, or a suspend broke it beyond its own recovery) counts as mismatched, so it is unmounted and mounted again.
   */
  private async checkExistingMount(
    ctx: MountContext,
    mountPath: string,
    newConfig: LambdaMicrovmMountConfig,
  ): Promise<'not_mounted' | 'matching' | 'mismatched'> {
    if ((await ctx.run(isMountPointCommand(mountPath))).exitCode !== 0) return 'not_mounted';
    // SIGKILL: a stat blocked on a dead FUSE mount may ignore SIGTERM.
    if (
      (await ctx.run(`timeout -s KILL ${MOUNT_STAT_SECONDS} stat -c %i "${mountPath}/." >/dev/null`)).exitCode !== 0
    ) {
      return 'mismatched';
    }
    const markerResult = await ctx.run(
      `cat "${MARKER_DIR}/${this.mounts.markerFilename(mountPath)}" 2>/dev/null || echo ""`,
    );
    const parsed = this.mounts.parseMarkerContent(markerResult.stdout.trim());
    if (!parsed) return 'mismatched';
    const newConfigHash = this.mounts.computeConfigHash(newConfig);
    return parsed.path === mountPath && parsed.configHash === newConfigHash ? 'matching' : 'mismatched';
  }
}

/**
 * Image versions as Lambda MicroVMs gives them ("3.0"), compared part by part as numbers; a part that is not one
 * compares as text.
 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.');
  const pb = b.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '0';
    const y = pb[i] ?? '0';
    const nx = Number(x);
    const ny = Number(y);
    const d = Number.isFinite(nx) && Number.isFinite(ny) ? nx - ny : x.localeCompare(y);
    if (d) return Math.sign(d);
  }
  return 0;
}
