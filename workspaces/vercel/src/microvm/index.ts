/**
 * Vercel Sandbox (MicroVM) Provider
 *
 * Wraps the official `@vercel/sandbox` SDK, which provisions ephemeral
 * Firecracker MicroVMs with a persistent in-session filesystem, command
 * execution, background processes, and exposed ports. Runtime-managed
 * sandboxes run Amazon Linux 2023; sandboxes started from a custom image or a
 * snapshot use whatever filesystem that image or snapshot contains.
 *
 * This is distinct from the `VercelServerlessSandbox` provider in this package, which
 * runs commands as Vercel serverless Functions and is stateless.
 *
 * @see https://vercel.com/docs/vercel-sandbox
 */

import type { RequestContext } from '@mastra/core/di';
import type {
  CommandResult,
  ExecuteCommandOptions,
  InstructionsOption,
  MastraSandboxOptions,
  ProviderStatus,
  SandboxFileInput,
  SandboxCloneOptions,
  SandboxInfo,
  SandboxNetworking,
} from '@mastra/core/workspace';
import { MastraSandbox, SandboxNotReadyError, assertModesUnsupported } from '@mastra/core/workspace';
import { Sandbox } from '@vercel/sandbox';
import type { NetworkPolicy, SandboxMounts, SandboxRegion } from '@vercel/sandbox';
import { VercelSandboxProcessManager } from './process-manager';

const LOG_PREFIX = '[VercelSandbox]';

/** Vercel Sandbox runtimes (default `node24`). */
export type VercelSandboxRuntime = 'node24' | 'node22' | 'node26' | 'python3.13';

// =============================================================================
// Options
// =============================================================================

/**
 * Vercel Sandbox (MicroVM) provider configuration.
 *
 * Authentication: the SDK uses the `VERCEL_OIDC_TOKEN` environment variable
 * automatically when available. To authenticate from an environment without
 * OIDC, supply `token`, `teamId`, and `projectId` together (falling back to
 * the `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, and `VERCEL_PROJECT_ID` env vars).
 */
export interface VercelSandboxOptions extends Omit<MastraSandboxOptions, 'processes'> {
  /** Unique identifier for this sandbox instance. */
  id?: string;
  /**
   * Optional sandbox name passed to the Vercel API. Auto-generated if omitted.
   *
   * A name is an identity: starting resumes the sandbox with this name when one
   * already exists, so creation options (including `networkPolicy`) apply only
   * when a new sandbox is created. An existing named sandbox keeps the
   * configuration it was created with.
   */
  sandboxName?: string;
  /** Vercel API token. Falls back to the `VERCEL_TOKEN` env var. */
  token?: string;
  /** Vercel team ID. Falls back to the `VERCEL_TEAM_ID` env var. */
  teamId?: string;
  /** Vercel project ID. Falls back to the `VERCEL_PROJECT_ID` env var. */
  projectId?: string;
  /**
   * Sandbox runtime. Ignored (and rejected if set explicitly) when `image` or
   * `source` is provided.
   * @default 'node24'
   */
  runtime?: VercelSandboxRuntime;
  /**
   * Vercel Container Registry (VCR) image to start the sandbox from, such as
   * `my-repo`, `my-repo:v1`, or a fully-qualified `vcr.vercel.com/...` URL.
   *
   * Mutually exclusive with `runtime` and `source`. When set, the sandbox is
   * created from the image and no default runtime is sent.
   */
  image?: string;
  /**
   * Start the sandbox from an existing filesystem snapshot. Only the snapshot
   * source form is supported; git and tarball sources are not exposed.
   *
   * Mutually exclusive with `runtime` and `image`. When set, the sandbox is
   * created from the snapshot and no default runtime is sent.
   */
  source?: { type: 'snapshot'; snapshotId: string };
  /**
   * Network policy for the sandbox, applied at creation time.
   *
   * Use `'deny-all'` to block all outbound traffic, `'allow-all'` (the
   * platform default) for full internet access, or an object with `allow`
   * domain rules and `subnets` CIDR lists.
   *
   * A newly created sandbox is protected by the policy from its first command.
   * It is not applied to an existing sandbox resumed by `sandboxName`. The SDK
   * can change the policy of a running sandbox through
   * `sandbox.sandbox.update({ networkPolicy })`; this adapter does not.
   */
  networkPolicy?: NetworkPolicy;
  /**
   * Timeout in milliseconds before the sandbox auto-terminates.
   * @default 300_000 // 5 minutes
   */
  timeout?: number;
  /** Resources to allocate. `vcpus` controls CPU count (2048 MB memory per vCPU). */
  resources?: { vcpus?: number };
  /** Ports to expose from the sandbox (up to 4). Access via `getInfo().metadata.domains`. */
  ports?: number[];
  /**
   * Vercel region to create the sandbox in, e.g. `'fra1'`, `'sfo1'`, `'hnd1'`.
   * Any Vercel region is accepted.
   * @default 'iad1'
   */
  region?: SandboxRegion;
  /**
   * Additional regions the sandbox can fail over to, in order.
   *
   * Must not include `region`. An empty array creates the sandbox with no
   * failover regions.
   */
  failoverRegions?: SandboxRegion[];
  /**
   * Vercel Drive mounts, keyed by the mount path inside the sandbox, e.g.
   * `{ '/data': drive }` or `{ '/data': { drive: 'my-drive', mode: 'read-write' } }`.
   * A value is a `Drive` instance (read-write), a `drive.snapshot()` (read-only),
   * or an explicit `{ drive: string, mode }` where `drive` is the Drive's name.
   *
   * Mounts are creation-time inputs: the SDK applies them only when it creates
   * the sandbox, so they cannot be added to a running sandbox. A named sandbox
   * that already exists is resumed unchanged and keeps the mounts it was
   * created with. Creating, sharing, and deleting the Drive itself stays with
   * the caller.
   */
  mounts?: SandboxMounts;
  /** Default environment variables inherited by all commands. */
  env?: Record<string, string>;
  /** Custom metadata surfaced via `getInfo()`. */
  metadata?: Record<string, unknown>;
  /**
   * Custom instructions that override the default instructions
   * returned by `getInstructions()`.
   *
   * - `string` — Fully replaces the default instructions. Pass an empty
   *   string to suppress instructions entirely.
   * - `(opts) => string` — Receives the default instructions and optional
   *   request context so you can extend or customise per-request.
   */
  instructions?: InstructionsOption;
}

// =============================================================================
// Implementation
// =============================================================================

/**
 * Vercel Sandbox (MicroVM) provider for Mastra workspaces.
 *
 * @example Basic usage
 * ```typescript
 * import { Workspace } from '@mastra/core/workspace';
 * import { VercelSandbox } from '@mastra/vercel';
 *
 * const workspace = new Workspace({
 *   sandbox: new VercelSandbox({ runtime: 'node24', timeout: 600_000 }),
 * });
 *
 * const result = await workspace.sandbox.executeCommand('node', ['--version']);
 * ```
 */
export class VercelSandbox extends MastraSandbox {
  readonly id: string;
  readonly name = 'VercelSandbox';
  readonly provider = 'vercel-sandbox';
  status: ProviderStatus = 'pending';

  declare readonly processes: VercelSandboxProcessManager;

  /**
   * Networking capability: public HTTPS URLs for exposed ports.
   * A port must be declared in `ports` at construction time for a URL to exist.
   */
  readonly networking: SandboxNetworking = {
    getPortUrl: async (port: number): Promise<string | null> => {
      const sandbox = this._sandbox ?? (await this.attach());
      if (!sandbox) return null;
      try {
        return sandbox.domain(port);
      } catch {
        // Port has no associated route (not declared in `ports`).
        return null;
      }
    },
  };

  private _sandbox: Sandbox | null = null;
  /** True when `_sandbox` came from a resume-less lookup — `start()` must still resume it. */
  private _attachedWithoutResume = false;
  private _createdAt: Date | null = null;

  private readonly _sandboxName?: string;
  private readonly _token?: string;
  private readonly _teamId?: string;
  private readonly _projectId?: string;
  private readonly _runtime?: VercelSandboxRuntime;
  private readonly _image?: string;
  private readonly _source?: { type: 'snapshot'; snapshotId: string };
  private readonly _networkPolicy?: NetworkPolicy;
  private readonly _timeout: number;
  private readonly _vcpus?: number;
  private readonly _ports?: number[];
  private readonly _region?: SandboxRegion;
  private readonly _failoverRegions?: SandboxRegion[];
  private readonly _mounts?: SandboxMounts;
  private readonly _env: Record<string, string>;
  private readonly _metadata: Record<string, unknown>;
  private readonly _instructionsOverride?: InstructionsOption;
  private readonly _constructorOptions: VercelSandboxOptions;

  constructor(options: VercelSandboxOptions = {}) {
    super({
      ...options,
      name: 'VercelSandbox',
      processes: new VercelSandboxProcessManager(),
    });

    const { runtime, image, source } = options;
    if (runtime !== undefined && image !== undefined) {
      throw new Error(`${LOG_PREFIX} 'runtime' and 'image' are mutually exclusive; provide only one.`);
    }
    if (runtime !== undefined && source !== undefined) {
      throw new Error(`${LOG_PREFIX} 'runtime' and 'source' are mutually exclusive; provide only one.`);
    }
    if (image !== undefined && source !== undefined) {
      throw new Error(`${LOG_PREFIX} 'image' and 'source' are mutually exclusive; provide only one.`);
    }

    this.id = options.id ?? `vercel-sandbox-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this._sandboxName = options.sandboxName;
    this._token = options.token ?? process.env.VERCEL_TOKEN;
    this._teamId = options.teamId ?? process.env.VERCEL_TEAM_ID;
    this._projectId = options.projectId ?? process.env.VERCEL_PROJECT_ID;
    // The legacy `node24` default applies only to a runtime-based sandbox;
    // image and snapshot sources reject an accompanying runtime, so they leave
    // it unset and `start()` sends no runtime key.
    this._runtime = runtime ?? (image !== undefined || source !== undefined ? undefined : 'node24');
    this._image = image;
    this._source = source;
    this._networkPolicy = options.networkPolicy;
    this._timeout = options.timeout ?? 300_000;
    this._vcpus = options.resources?.vcpus;
    this._ports = options.ports;
    this._region = options.region;
    this._failoverRegions = options.failoverRegions;
    this._mounts = options.mounts;
    this._env = options.env ?? {};
    this._metadata = options.metadata ?? {};
    this._instructionsOverride = options.instructions;
    this._constructorOptions = { ...options };
  }

  /**
   * Construct a sibling `VercelSandbox` that inherits this sandbox's
   * configuration (credentials, runtime, resources, ports, metadata,
   * instructions) with per-instance overrides.
   *
   * Performs no I/O — the sandbox clone provisions a fresh MicroVM on its
   * own `start()` (Vercel sandboxes cannot be reconnected to, so
   * `options.sandboxId` is ignored). Use it when one configured sandbox acts
   * as the template for a fleet of independent sandboxes (e.g. one per
   * project).
   *
   * `options.idleTimeoutMinutes` maps to the Vercel sandbox `timeout` (ms).
   */
  clone(options: SandboxCloneOptions = {}): VercelSandbox {
    const { id: _id, sandboxName: _sandboxName, ...base } = this._constructorOptions;
    return new VercelSandbox({
      ...base,
      ...(options.id !== undefined && { id: options.id }),
      ...(options.env !== undefined && { env: options.env }),
      ...(options.idleTimeoutMinutes !== undefined && { timeout: options.idleTimeoutMinutes * 60_000 }),
    });
  }

  /**
   * The underlying `@vercel/sandbox` instance.
   * Throws if the sandbox has not been started yet.
   */
  get sandbox(): Sandbox {
    if (!this._sandbox) {
      throw new SandboxNotReadyError(this.id);
    }
    return this._sandbox;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Attach to an existing named sandbox WITHOUT resuming it (`resume: false`),
   * so lookups (URL resolution, stop, destroy) never wake a stopped sandbox
   * and start billing. Returns null when unnamed or when no sandbox with this
   * name exists.
   */
  private async attach(): Promise<Sandbox | null> {
    if (this._sandbox) return this._sandbox;
    if (!this._sandboxName) return null;

    try {
      this._sandbox = await Sandbox.get({
        name: this._sandboxName,
        resume: false,
        ...this.credentialParams(),
      });
      this._attachedWithoutResume = true;
      return this._sandbox;
    } catch {
      return null;
    }
  }

  /**
   * The token is the credential: when provided, the SDK requires teamId and
   * projectId alongside it. Without a token the SDK authenticates via the
   * `VERCEL_OIDC_TOKEN`; a stray teamId/projectId (for example, an exported
   * `VERCEL_TEAM_ID` in the shell) must not break OIDC auth, so it is ignored.
   */
  private credentialParams(): { token: string; teamId: string; projectId: string } | Record<string, never> {
    if (!this._token) return {};
    if (!(this._teamId && this._projectId)) {
      throw new Error(
        `${LOG_PREFIX} Incomplete credentials. Provide token, teamId, and projectId together ` +
          `(or the VERCEL_TOKEN, VERCEL_TEAM_ID, and VERCEL_PROJECT_ID env vars), ` +
          `or omit the token to use the VERCEL_OIDC_TOKEN.`,
      );
    }
    return { token: this._token, teamId: this._teamId, projectId: this._projectId };
  }

  async start(): Promise<void> {
    // A sandbox attached via a resume-less lookup still needs an actual
    // resume, so only a started/resumed sandbox short-circuits here.
    if (this._sandbox && !this._attachedWithoutResume) {
      return;
    }

    this.logger.debug(`${LOG_PREFIX} Creating sandbox...`, {
      environment: this._environmentLabel(),
      timeout: this._timeout,
    });

    const params = {
      // Exactly one environment selection is sent. The SDK's parameter union
      // rejects a runtime alongside image or snapshot source, so each is spread
      // only when selected rather than passed as an explicit `undefined`.
      ...(this._image !== undefined
        ? { image: this._image }
        : this._source !== undefined
          ? { source: this._source }
          : { runtime: this._runtime }),
      timeout: this._timeout,
      ...(this._networkPolicy !== undefined ? { networkPolicy: this._networkPolicy } : {}),
      ...(this._vcpus ? { resources: { vcpus: this._vcpus } } : {}),
      ...(this._ports?.length ? { ports: this._ports } : {}),
      // `region`/`failoverRegions`/`mounts` are forwarded only when configured,
      // so unset options stay absent from the SDK request. The `!== undefined`
      // checks keep an explicit empty `failoverRegions` array meaningful.
      ...(this._region !== undefined ? { region: this._region } : {}),
      ...(this._failoverRegions !== undefined ? { failoverRegions: this._failoverRegions } : {}),
      ...(this._mounts !== undefined ? { mounts: this._mounts } : {}),
      ...(Object.keys(this._env).length ? { env: this._env } : {}),
      ...this.credentialParams(),
    };

    // Named sandboxes are an identity: get-or-create resumes the existing
    // sandbox (snapshot restore) if one with this name exists, otherwise
    // creates a fresh one with the name. Unnamed sandboxes always create.
    // The SDK does not apply creation parameters to a sandbox it finds, so
    // every creation option above (including `networkPolicy`) only takes
    // effect when a new sandbox is created.
    this._sandbox = this._sandboxName
      ? await Sandbox.getOrCreate({ ...params, name: this._sandboxName })
      : await Sandbox.create(params);
    this._attachedWithoutResume = false;

    this._createdAt = new Date();
    this.logger.debug(`${LOG_PREFIX} Sandbox ready: ${this._sandbox.name}`);
  }

  /** Snapshot-stop: the filesystem persists and a named sandbox resumes on the next `start()`. */
  async stop(): Promise<void> {
    const sandbox = this._sandbox ?? (await this.attach());
    if (!sandbox) {
      return;
    }
    // Stop failures propagate — a sandbox that failed to stop is still
    // running (and billing), so callers must not assume it snapshotted.
    await sandbox.stop();
    this._sandbox = null;
    this._attachedWithoutResume = false;
  }

  /** Permanently delete the sandbox and its snapshots. */
  async destroy(): Promise<void> {
    // Attach by name when needed so destroy works from a fresh process
    // (e.g. a `getDeployment()` handle) without resuming the sandbox first.
    const sandbox = this._sandbox ?? (await this.attach());
    if (!sandbox) {
      return;
    }
    // Delete failures propagate — a sandbox that failed to delete still
    // exists, so callers must not assume cleanup completed.
    await sandbox.delete();
    this._sandbox = null;
    this._attachedWithoutResume = false;
  }

  // ---------------------------------------------------------------------------
  // File Upload
  // ---------------------------------------------------------------------------

  /**
   * Bulk-write files into the sandbox filesystem via the SDK's native upload.
   * Relative paths resolve against /vercel/sandbox.
   *
   * Per-file permission modes are not supported; an explicit `mode` is
   * rejected rather than silently discarded.
   */
  async writeFiles(files: SandboxFileInput[]): Promise<void> {
    assertModesUnsupported(files, 'Vercel');
    await this.ensureRunning();
    await this.sandbox.writeFiles(files.map(f => ({ path: f.path, content: f.content })));
  }

  /**
   * Extend the running sandbox's lifetime by `ms` milliseconds.
   *
   * Lazily starts the sandbox if it is not running yet — a stopped sandbox has
   * no live session to extend, and the SDK's `extendTimeout` only applies to a
   * running instance. Repeated calls reuse the same sandbox rather than
   * creating a new one. The SDK enforces the provider's maximum timeout and
   * any rejection is surfaced unchanged.
   */
  async extendTimeout(ms: number): Promise<void> {
    await this.ensureRunning();
    await this.sandbox.extendTimeout(ms);
  }

  // ---------------------------------------------------------------------------
  // Command Execution
  // ---------------------------------------------------------------------------

  async executeCommand(command: string, args?: string[], options?: ExecuteCommandOptions): Promise<CommandResult> {
    await this.ensureRunning();

    const startTime = Date.now();
    const fullCommand = args?.length ? `${command} ${args.join(' ')}` : command;
    this.logger.debug(`${LOG_PREFIX} Executing: ${fullCommand}`, { cwd: options?.cwd });

    // Constructor env seeds the sandbox env, so getEnv() covers it plus any setEnv updates
    const mergedEnv = { ...this.getEnv(), ...options?.env };
    const env = Object.fromEntries(
      Object.entries(mergedEnv).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );

    // Race the command against the optional timeout so we can return a partial
    // result with a 124 exit code (matching other providers) instead of hanging.
    // On timeout we abort the in-flight command so it stops running in the VM.
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const abortController = new AbortController();
    const forwardAbort = () => abortController.abort();
    if (options?.abortSignal) {
      if (options.abortSignal.aborted) abortController.abort();
      else options.abortSignal.addEventListener('abort', forwardAbort, { once: true });
    }
    const signal = abortController.signal;
    const timeoutPromise = options?.timeout
      ? new Promise<'timeout'>(resolve => {
          timeoutId = setTimeout(() => resolve('timeout'), options.timeout);
        })
      : null;

    try {
      const cwd = options?.cwd ?? this.workingDirectory;
      const commandPromise = this.sandbox.runCommand({
        // Without args the string is a shell command, as the WorkspaceSandbox contract documents.
        ...(args?.length ? { cmd: command, args } : { cmd: 'sh', args: ['-c', command] }),
        ...(cwd ? { cwd } : {}),
        ...(Object.keys(env).length ? { env } : {}),
        signal,
      });

      const finished = timeoutPromise ? await Promise.race([commandPromise, timeoutPromise]) : await commandPromise;

      if (finished === 'timeout') {
        abortController.abort();
        return {
          command: fullCommand,
          args,
          success: false,
          exitCode: 124,
          stdout: '',
          stderr: `Command timed out after ${options!.timeout}ms`,
          executionTimeMs: Date.now() - startTime,
          timedOut: true,
        };
      }

      const [stdout, stderr] = await Promise.all([finished.stdout(), finished.stderr()]);

      if (options?.onStdout && stdout) options.onStdout(stdout);
      if (options?.onStderr && stderr) options.onStderr(stderr);

      return {
        command: fullCommand,
        args,
        success: finished.exitCode === 0,
        exitCode: finished.exitCode,
        stdout,
        stderr,
        executionTimeMs: Date.now() - startTime,
      };
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      options?.abortSignal?.removeEventListener('abort', forwardAbort);
    }
  }

  // ---------------------------------------------------------------------------
  // Info & Instructions
  // ---------------------------------------------------------------------------

  getInfo(): SandboxInfo {
    const domains: Record<number, string> = {};
    if (this._sandbox && this._ports?.length) {
      for (const port of this._ports) {
        try {
          domains[port] = this._sandbox.domain(port);
        } catch {
          // Port may not have an associated route yet — skip.
        }
      }
    }

    return {
      id: this.id,
      name: this.name,
      provider: this.provider,
      status: this.status,
      createdAt: this._createdAt ?? new Date(),
      metadata: {
        ...this._metadata,
        sandboxName: this._sandbox?.name,
        runtime: this._runtime,
        timeout: this._timeout,
        ...(this._vcpus ? { vcpus: this._vcpus } : {}),
        ...(this._ports?.length ? { ports: this._ports, domains } : {}),
      },
    };
  }

  // Matches the resolveInstructions pattern in @mastra/core/workspace.
  getInstructions(opts?: { requestContext?: RequestContext }): string {
    if (this._instructionsOverride === undefined) return this._getDefaultInstructions();
    if (typeof this._instructionsOverride === 'string') return this._instructionsOverride;
    const defaultInstructions = this._getDefaultInstructions();
    return this._instructionsOverride({ defaultInstructions, requestContext: opts?.requestContext });
  }

  /** One-line description of what the sandbox is created from, for instructions. */
  private _environmentLabel(): string {
    if (this._image !== undefined) return `Image: ${this._image}`;
    if (this._source !== undefined) return `Filesystem restored from snapshot ${this._source.snapshotId}`;
    return `Runtime: ${this._runtime}`;
  }

  private _getDefaultInstructions(): string {
    // Only runtime-managed sandboxes are known to run Amazon Linux 2023 with
    // `dnf`. A custom image or a restored snapshot can hold any filesystem, so
    // those sandboxes get no OS or package-manager claims.
    const runtimeManaged = this._image === undefined && this._source === undefined;
    return [
      runtimeManaged
        ? 'Vercel Sandbox: an ephemeral Firecracker MicroVM running Amazon Linux 2023.'
        : 'Vercel Sandbox: an ephemeral Firecracker MicroVM.',
      `- ${this._environmentLabel()}. Working directory defaults to /vercel/sandbox.`,
      this._sandboxName
        ? '- Persistent filesystem: stopping snapshots the filesystem and the named sandbox resumes it on the next start. Processes do not survive a stop.'
        : '- Persistent filesystem within the session; state is lost when the sandbox stops.',
      runtimeManaged
        ? '- Runs as the vercel-sandbox user with sudo access (install packages via dnf).'
        : '- Runs as the vercel-sandbox user with sudo access.',
      `- The sandbox auto-terminates after ${Math.round(this._timeout / 1000)} seconds.`,
      ...(this._ports?.length
        ? [`- Exposed ports: ${this._ports.join(', ')} (reachable via public HTTPS domains).`]
        : []),
      '- Background/long-running processes are supported via the process tools.',
      '- Workspace filesystem mounting tools are not available through this Mastra adapter; the underlying Vercel Sandbox supports FUSE mounts.',
    ].join('\n');
  }
}
