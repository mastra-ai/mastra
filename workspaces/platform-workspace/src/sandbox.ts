import { createHash } from 'node:crypto';
import { posix as posixPath } from 'node:path';

import {
  ATTACH_TIMEOUT_MS,
  CommandsApiProcessHandle,
  CommandsApiProcessManager,
  SANDBOX_TIMEOUT_GRACE_MS,
  SandboxAsleepError,
  SandboxGoneError,
  SandboxUnresponsiveError,
} from '@internal/workspace';
import type { CommandsApi, CommandsApiHandle, CommandsApiOperation } from '@internal/workspace';
import type { RequestContext } from '@mastra/core/di';
import type {
  CommandResult,
  ExecuteCommandOptions,
  InstructionsOption,
  ProcessHandle,
  MastraSandboxOptions,
  ProviderStatus,
  SandboxCloneOptions,
  SandboxProcessManager,
  SandboxInfo,
  SandboxComputer,
  SandboxNetworking,
  SandboxStartResult,
  SpawnProcessOptions,
} from '@mastra/core/workspace';
import { MastraSandbox, SandboxError, SandboxNotReadyError } from '@mastra/core/workspace';
import { AuthenticationError, SandboxNotRunningError, SandboxUnreachableError, TimeoutError } from 'e2b';
import type { PlatformClientOptions, PlatformRequestOptions } from './client.js';
import { DEFAULT_REQUEST_TIMEOUT_MS, PlatformApiError, PlatformClient } from './client.js';
import { COMPUTER_VIEWER_PORT, createLazyPlatformComputer } from './computer-loader.js';
import type { PlatformComputer } from './computer.js';
import type { E2BCommandsFactory, E2BFiles, E2BFilesFactory, ExecLease } from './e2b-exec.js';
import { commandsForLease, e2bFilesForLease } from './e2b-exec.js';
import { experimentalComputerEnabled } from './experimental.js';
import { isBrokenSandboxError, PlatformSandboxFilesystem } from './sandbox-filesystem.js';
import type { SandboxTemplateBuilder, SerializedSandboxTemplate } from './template.js';
import { getSandboxTemplateBuildEnvs, serializeSandboxTemplate } from './template.js';

export type PlatformSandboxNetworkIsolation = 'ISOLATED' | 'PRIVATE';

export type PlatformSandboxTemplate =
  | SandboxTemplateBuilder
  | (() => SandboxTemplateBuilder | undefined | Promise<SandboxTemplateBuilder | undefined>);

export interface PlatformSandboxOptions extends Omit<MastraSandboxOptions, 'processes'>, PlatformClientOptions {
  id?: string;
  environmentId?: string;
  sandboxId?: string;
  /**
   * What `start()` does when `sandboxId` is set but the platform reports that
   * sandbox is gone (404, 410, or a destroyed record).
   *
   * - `'best-effort'` (default): provision a replacement sandbox.
   * - `'required'`: throw a `SandboxError` with code `SANDBOX_REATTACH_FAILED`
   *   instead of provisioning, so the caller can surface the lost VM. An exec
   *   or file operation that finds the sandbox gone (410) throws the same
   *   error and keeps `sandboxId`, so no later `start()` provisions either.
   */
  reattach?: 'best-effort' | 'required';
  /** Boot-only fallback checkpoint for a fresh sandbox whose primary recovery key has no state. */
  seedCheckpointName?: string;
  /**
   * Template builder or a lazy resolver for one. The resolver runs only when
   * start() must provision a fresh sandbox. Platform content-addresses the
   * serialized definition and starts or reuses its provider build without
   * blocking sandbox creation. With E2B, cpuCount() and memoryMB() default to 2
   * CPUs and 1,024 MB; the latest setters determine the template identity and
   * stale fallback is restricted to builds with the same effective resources.
   * A provider-base fallback may use provider-default resources while the exact
   * build is pending; inspect templatePending to detect that case.
   * `setEnvs(values, { ephemeral: true })`
   * supplies build-only values outside the serialized definition, content
   * identity, and persistent template record. Resolver failures also fall back
   * to the provider default and are retried on the next fresh provision.
   */
  template?: PlatformSandboxTemplate;
  /**
   * How long `start()` waits for a template that must finish building before
   * the sandbox can boot (proxy 503 `sandbox_template_building`), in
   * milliseconds. Set `0` to fail immediately. Defaults to 15 minutes.
   */
  templateBuildTimeoutMs?: number;
  idleTimeoutMinutes?: number;
  networkIsolation?: PlatformSandboxNetworkIsolation;
  /**
   * Let anyone with a port's URL reach it, without signing in. Off by default:
   * ports are private and open through a signed-in preview link. The URL is
   * the same either way. Fixed when the sandbox is created.
   */
  publicPorts?: boolean;
  env?: Record<string, string>;
  timeout?: number;
  instructions?: InstructionsOption;
  /** Injected E2B files-API handle used by {@link PlatformSandbox.filesystem} in tests. */
  e2bFilesFactory?: E2BFilesFactory;
  /** Injected E2B commands-API handle used by {@link PlatformSandbox.processes} in tests. */
  e2bCommandsFactory?: E2BCommandsFactory;
  /**
   * Give the agent the Linux desktop booted by a template built with
   * `.desktop()`: screenshots, mouse, keyboard and the accessibility tree,
   * exposed as `sandbox.computer` and the workspace
   * `mastra_workspace_computer_*` tools. Needs a `template` (a builder with
   * `.desktop()` or a template resolver that returns one; a
   * `seedCheckpointName` alone is not enough); E2B only.
   * `sandbox.computer.streamUrl()` returns a noVNC viewer link for a human.
   *
   * Give the agent `defaultOptions: { toolCallConcurrency: 1 }`: by default the tool calls of
   * one model step run concurrently and can reach the desktop out of order.
   *
   * @experimental Ignored unless `MASTRA_EXPERIMENTAL_COMPUTER=true`.
   */
  computer?: boolean;
}

interface ExecLeaseResponse {
  sandboxId: string;
  providerResourceId: string;
  jwt: string;
  wsEndpoint: string;
  expiresAt: string | null;
}

interface CachedExecLease extends ExecLease {
  sandboxId: string;
  providerResourceId: string;
  expiresAtMs: number | null;
}

/**
 * How long before a lease's stated `expiresAt` we should treat it as
 * expired. Avoids a race where the JWT is valid at cache-hit time but the
 * server rejects it by the time the call reaches the VM.
 */
const LEASE_REFRESH_MARGIN_MS = 60_000;

/** Platform's idle timeout when the sandbox doesn't set one. */
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
/** The longest Platform keeps a sandbox running from one lease. */
const MAX_KEEP_AWAKE_MS = 24 * 60 * 60_000;

interface CreateSandboxResponse {
  /** Whether the VM is running or asleep, from proxies that report it. */
  state?: 'running' | 'paused';
  id: string;
  providerResourceId?: string | null;
  status?: string;
  createdAt?: string;
  destroyedAt?: string | null;
  /**
   * Present when the sandbox booted from a prior member of the same
   * template family or the provider base template while the requested
   * exact template continues to build in the background. Absent when the
   * sandbox booted on the exact template. See {@link SandboxTemplatePending}
   * for semantics.
   *
   * Only emitted by the create route today; reattach responses never carry
   * this field.
   */
  templatePending?: SandboxTemplatePending;
}

/** Max attempts for `POST /sandbox` when the proxy returns transient 5xx errors. */
const CREATE_MAX_ATTEMPTS = 3;
/** Base delay between create retries; multiplied by the attempt number. */
const CREATE_RETRY_BASE_DELAY_MS = 2_000;
/** How long `start()` waits for a required template build (proxy 503 `sandbox_template_building`). */
const DEFAULT_TEMPLATE_BUILD_TIMEOUT_MS = 15 * 60_000;
/** Poll interval when the proxy omits `Retry-After`; also the floor/ceiling clamp below. */
const TEMPLATE_BUILD_POLL_MS = 5_000;
const TEMPLATE_BUILD_MAX_POLL_MS = 30_000;

/**
 * Observability handle for a template that was requested but is still being
 * built by the platform. Present on {@link CreateSandboxResponse} and echoed
 * as {@link PlatformSandbox.templatePending} when the sandbox booted from
 * a prior member of the same template family or from the provider's base
 * template while the exact template continues to build in the background.
 * Absent when the sandbox booted on the exact template.
 *
 * `PlatformSandbox` does not act on this: freshness is reconciled by the
 * caller's own `onStart` runtime setup (e.g. `git fetch && checkout`), not
 * by replaying template operations inside the running sandbox.
 */
export interface SandboxTemplatePending {
  templateId: string;
  retryAfterMs: number;
}

/**
 * Thrown by a command's wait when its connection to the sandbox dropped and
 * it could not reattach. The process may still be running, so this isn't
 * an exit: callers can retry at a higher level (e.g. reprovision the sandbox)
 * or surface the error.
 */
export class SandboxExecTransportError extends Error {
  /** Why the connection ended, as a sandbox error code that reports the command's failure reason. */
  readonly code: 'SANDBOX_GONE' | 'SANDBOX_UNRESPONSIVE' | 'SANDBOX_CONNECTION_LOST';
  readonly sandboxId: string | undefined;
  readonly command: string;
  readonly attempts: number;
  readonly closeReason: string | undefined;
  /** The envd URL of the lease the command last ran over. */
  readonly wsEndpoint: string;

  constructor(
    message: string,
    diagnostics: {
      sandboxId?: string;
      command: string;
      attempts: number;
      closeReason?: string;
      wsEndpoint: string;
      code?: SandboxExecTransportError['code'];
    },
  ) {
    super(message);
    this.name = 'SandboxExecTransportError';
    this.code = diagnostics.code ?? 'SANDBOX_CONNECTION_LOST';
    this.sandboxId = diagnostics.sandboxId;
    this.command = diagnostics.command;
    this.attempts = diagnostics.attempts;
    this.closeReason = diagnostics.closeReason;
    this.wsEndpoint = diagnostics.wsEndpoint;
  }
}

/**
 * Outcome of {@link PlatformSandbox.captureCheckpoint}.
 *
 * `captured` and `coalesced` both represent a successful capture the caller
 * can persist against — they carry the checkpoint name inline so callers
 * don't have to reach back into the sandbox instance to learn what was
 * written. `skipped` carries a machine-readable `reason` so the discriminant
 * set stays extensible.
 *
 * Note: the platform proxy's own `skipped` (returned when the upstream
 * sandbox is already destroyed) is mapped to `sandbox-not-running` here so
 * callers branch on a single discriminant. The diagnostic
 * distinction (pre-flight vs post-hoc discovery) is preserved in log lines,
 * not the return type — see {@link PlatformSandbox.captureCheckpoint}.
 */
export type CaptureCheckpointResult =
  | { status: 'captured'; checkpointName: string }
  | { status: 'coalesced'; checkpointName: string }
  | { status: 'skipped'; reason: 'sandbox-not-running' };

/** E2B's sandbox control port (envd). Never a preview. */
const E2B_CONTROL_PORT = 49983;

/** A cookie that signs a browser in to a sandbox port, in the shape browsers like Playwright accept. */
export interface SandboxPortAuthCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Unix time in seconds. */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Lax';
}

/**
 * Thrown when `/exec-lease` returns 410 Gone — the sandbox has been destroyed
 * (idle GC, quota reclamation, etc.). The client cannot recover from
 * this on its own because it does not own the binding store; only the fleet
 * layer can clear the stale sandbox id and provision a fresh one. Callers
 * (typically `SandboxFleet`) must catch this and reprovision-and-replay.
 *
 * When this is thrown the cached `_lease` and `_sandboxId` on the sandbox
 * instance are cleared, so the next `ensureRunning()` on a reused instance
 * will re-provision cleanly.
 */
export class SandboxDestroyedError extends SandboxGoneError {
  readonly sandboxId: string | undefined;
  readonly command: string;
  readonly attempts: number;

  constructor(message: string, diagnostics: { sandboxId?: string; command: string; attempts: number }) {
    super(message);
    this.name = 'SandboxDestroyedError';
    this.sandboxId = diagnostics.sandboxId;
    this.command = diagnostics.command;
    this.attempts = diagnostics.attempts;
  }
}

/** Cap on one file command (a recursive copy can be large) when the sandbox sets no timeout. */
const FILE_COMMAND_TIMEOUT_MS = 10 * 60_000;

function shellQuote(arg: string): string {
  if (/^[a-zA-Z0-9._\-/=:@]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * `command` run from `cwd` by a leading shell `cd`, with the transports left to
 * start in the working directory. The exec transports report a `cwd` that
 * doesn't exist as a broken connection (retried, then "transport failed"), so
 * changing directory in the shell turns it into an ordinary failed command.
 *
 * A relative `cwd` resolves under `workingDirectory`. An absolute one outside it
 * that doesn't exist falls back to the same path under `workingDirectory`: the
 * workspace file tools read absolute paths that way (`/repo` is
 * `<workingDirectory>/repo`), so agents pass command `cwd`s the same way.
 */
export function commandInCwd(command: string, cwd: string | undefined, workingDirectory: string | undefined): string {
  if (!cwd) return command;
  const normalize = (dir: string) => posixPath.normalize(dir).replace(/(.)\/$/, '$1');
  const base = workingDirectory ? normalize(workingDirectory) : undefined;
  const target = normalize(base && !cwd.startsWith('/') ? posixPath.join(base, cwd) : cwd);
  if (target === base) return command;
  const candidates = [target];
  if (base && cwd.startsWith('/') && !target.startsWith(`${base}/`)) candidates.push(posixPath.join(base, target));
  const branches = candidates.map(
    (dir, i) => `${i === 0 ? 'if' : 'elif'} [ -d ${shellQuote(dir)} ]; then cd -- ${shellQuote(dir)} || exit 1`,
  );
  const tried = candidates.length > 1 ? ` (also tried ${candidates[1]})` : '';
  const notFound = shellQuote(`Working directory not found: ${target}${tried}`);
  return `${branches.join('; ')}; else echo ${notFound} >&2; exit 1; fi\n${command}`;
}

/** Reaches the sandbox's commands handle without making it part of the class's public API. */
const withCommands = Symbol('withCommands');
/** Keeps the sandbox running for a process's time limit, without making it public API. */
const keepAwakeFor = Symbol('keepAwakeFor');
/** Spawns the sandbox's own file commands, whose timeout is a safety cap rather than a reason to stay awake. */
const spawnFileCommand = Symbol('spawnFileCommand');
const isAsleep = Symbol('isAsleep');
/** The envd URL of the sandbox's current lease, for transport errors. */
const leaseEndpoint = Symbol('leaseEndpoint');

/**
 * Background processes on an E2B-backed sandbox through envd's commands API,
 * reached with the same lease `executeCommand` uses. Output streams while the
 * process runs, `kill` stops it, and `list` reports what is running in the VM.
 */
class PlatformCommandsProcessManager extends CommandsApiProcessManager<PlatformSandbox> {
  async spawn(command: string, options: SpawnProcessOptions = {}): Promise<ProcessHandle> {
    const { cwd, ...rest } = options;
    // `executeCommand` spawns here too. A process without a timeout is left to sleep with the sandbox.
    await this.sandbox[keepAwakeFor](rest.timeout);
    return super.spawn(commandInCwd(command, cwd, this.sandbox.workingDirectory), rest);
  }

  [spawnFileCommand](command: string, options: SpawnProcessOptions): Promise<ProcessHandle> {
    return super.spawn(command, options);
  }

  runCommands<T>(operation: CommandsApiOperation, fn: (commands: CommandsApi) => Promise<T>): Promise<T> {
    return this.sandbox[withCommands](operation, fn);
  }

  /**
   * `executeCommand` releases its process when the wait ends. A process the sandbox
   * went to sleep under is still running, so keep it for the wait that wakes it.
   */
  release(pid: string): void {
    const handle = this._tracked.get(pid);
    if (handle instanceof PlatformProcessHandleOverLease && handle.asleep && handle.exitCode === undefined) return;
    super.release(pid);
  }

  protected createHandle(
    inner: CommandsApiHandle,
    stdinMode: SpawnProcessOptions['stdinMode'],
    options?: SpawnProcessOptions,
  ): CommandsApiProcessHandle {
    return new PlatformProcessHandleOverLease(inner, this, Date.now(), stdinMode, options);
  }
}

/**
 * The output stream ended but the process didn't: the sandbox went to sleep, or
 * the connection to it was lost. E2B reports these as `TimeoutError`s, like a
 * real stream deadline, so tell them apart by type, or by envd's `Unavailable` code.
 */
function isLeaseStreamDrop(error: unknown): error is TimeoutError {
  return (
    error instanceof SandboxNotRunningError ||
    error instanceof SandboxUnreachableError ||
    (error instanceof TimeoutError && error.message.startsWith('[unavailable]'))
  );
}

/**
 * The sandbox didn't answer in time: a request to it timed out (the SDK's handshake or
 * command deadline), or this client's own request timeout fired. A command that fails this
 * way usually ran on a sandbox out of memory or CPU.
 */
function isUnresponsiveSandboxError(error: unknown): error is Error {
  if (error instanceof DOMException && error.name === 'TimeoutError') return true;
  return error instanceof TimeoutError && !isLeaseStreamDrop(error);
}

/**
 * The process left the VM while no stream was attached, so envd can't say how
 * it ended. Carries an exit code so the handle reads as exited: it shows in
 * `list()` and is released like any other finished process.
 */
class ProcessEndedUnseenError extends Error {
  readonly exitCode = 1;

  constructor(cause: unknown) {
    super(
      `${cause instanceof Error ? cause.message : String(cause)} (the process ended before it could be reattached)`,
    );
  }
}

/**
 * A process outlives the lease it was started with. When that lease expires
 * envd ends the output stream, so reattach on the current lease and keep
 * waiting. Output written between the drop and the reattach is not seen.
 */
class PlatformProcessHandleOverLease extends CommandsApiProcessHandle {
  /** One reattach loop shared by every `wait()` caller. */
  private exited?: Promise<{ exitCode: number }>;

  protected waitForExit(): Promise<{ exitCode: number }> {
    return (this.exited ??= this.waitAcrossLeases());
  }

  /** Set when the process has a timeout: until then the sandbox is kept awake for it. */
  private timeLimited = false;
  /** A wait ended because the sandbox slept. The next one was asked for, so it wakes it. */
  private slept = false;

  /** The last wait ended because the sandbox went to sleep; the process is still running. */
  get asleep(): boolean {
    return this.slept;
  }

  /** The current sleep: its `woken` promise, shared by every asleep error until a wait gets through again. */
  private sleeping?: { woken: Promise<void>; wake: () => void };

  _handleSandboxRestart(): void {
    super._handleSandboxRestart();
    this.woke();
  }

  private woke() {
    this.sleeping?.wake();
    this.sleeping = undefined;
  }

  /** When E2B ends a timed process on its own, carried to every reattached stream. */
  private deadline?: number;

  killAfterTimeout(ms: number): void {
    this.timeLimited = true;
    this.deadline = Date.now() + ms + SANDBOX_TIMEOUT_GRACE_MS;
    super.killAfterTimeout(ms);
  }

  private async waitAcrossLeases(): Promise<{ exitCode: number }> {
    // A long command can outlast several sleeps, so reattaching goes on as long as each
    // stream ran a while before dropping. Drops that come right back mean the sandbox
    // can't be reached, so a couple of those in a row end it.
    let quickDrops = 0;
    // Reattach tries this wait made, reported when it gives up.
    let attempts = 0;
    const reattach = () => {
      attempts++;
      return this.reattach();
    };
    for (;;) {
      const attachedAt = Date.now();
      try {
        const result = await this.inner.wait();
        // A wait that gets through ends any sleep, even one reported after the wake.
        this.woke();
        return result;
      } catch (error) {
        if (!isLeaseStreamDrop(error)) throw error;
        // A process with no timeout doesn't keep the sandbox awake: reattaching
        // would wake it, so say it's asleep and leave waking it to the caller.
        if (!this.timeLimited && !this.slept && (await this.manager.sandbox[isAsleep](error))) {
          this.exited = undefined;
          this.slept = true;
          if (!this.sleeping) {
            let wake!: () => void;
            this.sleeping = { woken: new Promise<void>(resolve => (wake = resolve)), wake };
          }
          // `woken` settles once a later wait wakes the sandbox, for watchers that
          // shouldn't wake it themselves, like the exit notification.
          throw Object.assign(
            new SandboxAsleepError(
              `The sandbox went to sleep while process ${this.pid} was running. It's paused, not ended: ` +
                `read its output with get_process_output to wake the sandbox and keep waiting.`,
              { pid: this.pid },
            ),
            { woken: this.sleeping.woken },
          );
        }
        quickDrops = Date.now() - attachedAt < QUICK_REATTACH_DROP_MS ? quickDrops + 1 : 0;
        // A sleeping sandbox refuses the lease it slept under, and that refusal drops it,
        // so the second try mints a fresh lease, which wakes the sandbox.
        const reattached =
          quickDrops < MAX_QUICK_REATTACH_DROPS ? ((await reattach()) ?? (await reattach())) : undefined;
        if (reattached === 'ended') {
          this.woke();
          throw new ProcessEndedUnseenError(error);
        }
        if (!reattached) {
          // Couldn't reach the VM: it may still be running, so leave it unexited
          // and killable, and let the next wait() try again.
          this.exited = undefined;
          throw new SandboxExecTransportError(
            `Lost the connection to process ${this.pid} in sandbox ${this.manager.sandbox.sandboxId ?? '(unknown)'} and could not reattach (${error.message})`,
            {
              sandboxId: this.manager.sandbox.sandboxId,
              command: this.command ?? '',
              attempts,
              closeReason: error.message,
              wsEndpoint: this.manager.sandbox[leaseEndpoint](),
              code:
                error instanceof SandboxNotRunningError
                  ? 'SANDBOX_GONE'
                  : error instanceof SandboxUnreachableError
                    ? 'SANDBOX_UNRESPONSIVE'
                    : 'SANDBOX_CONNECTION_LOST',
            },
          );
        }
        this.inner = reattached;
        this.slept = false;
        this.woke();
      }
    }
  }

  private reattach(): Promise<CommandsApiHandle | 'ended' | undefined> {
    const pid = this.inner.pid;
    return this.manager
      .runCommands('connect', async commands => {
        if (!(await commands.list()).some(proc => proc.pid === pid)) return 'ended' as const;
        return commands.connect(pid, {
          onStdout: data => this.emitStdout(data),
          onStderr: data => this.emitStderr(data),
          // A timed process keeps its backstop when the stream is replaced, in case the kill failed.
          timeoutMs: this.deadline === undefined ? ATTACH_TIMEOUT_MS : Math.max(1, this.deadline - Date.now()),
        });
      })
      .catch(error => {
        // The sandbox is gone (or may not be replaced): nothing left to reattach to, so say so.
        if (error instanceof SandboxDestroyedError || error instanceof SandboxError) throw error;
        return undefined;
      });
  }
}

/** An attach that drops sooner than this didn't reach a running sandbox. */
const QUICK_REATTACH_DROP_MS = 10_000;
/** How long past a command's own limit to wait for a sandbox that has stopped answering. */
const UNRESPONSIVE_GRACE_MS = 10_000;
/** How many quick drops in a row end the reattaching. */
const MAX_QUICK_REATTACH_DROPS = 2;

export class PlatformSandbox extends MastraSandbox {
  /** Always set: the base class builds it from `processes` (spawn + wait). */
  declare executeCommand: NonNullable<MastraSandbox['executeCommand']>;
  readonly id: string;
  readonly name = 'PlatformSandbox';
  readonly provider = 'platform';
  status: ProviderStatus = 'pending';
  declare readonly processes: SandboxProcessManager<PlatformSandbox>;
  /**
   * Populated from the platform's create/reattach response when the sandbox
   * booted from a prior member of the same template family or the provider
   * base template while the requested exact template continues to build in
   * the background.
   * `undefined` when the sandbox booted on the exact template (or when no
   * template was requested). Observability-only; consumers reconcile freshness
   * in their own runtime setup and reprovision to pick up the ready template
   * on a later start.
   */
  templatePending?: SandboxTemplatePending;

  /**
   * The platform's id for the provisioned sandbox, as returned by the create
   * or reattach response. Persist this to reattach later via the `sandboxId`
   * option. Undefined until the sandbox has been started in this process; a
   * `sandboxId` passed to the constructor is only a hint for `start()` and is
   * not reported here until the proxy confirms it.
   */
  get sandboxId(): string | undefined {
    return this.status === 'running' ? this._sandboxId : undefined;
  }

  /**
   * Port URLs for a running sandbox. Ports are private by default: anyone
   * in the sandbox's organization can open a port's URL in a browser after
   * signing in to the platform, and anyone else is turned away. The URL
   * doesn't expire, so it's the one to share.
   */
  /**
   * The agent's desktop, present when the sandbox was created with
   * `computer: true` and `MASTRA_EXPERIMENTAL_COMPUTER=true`.
   */
  declare readonly computer?: SandboxComputer;

  readonly networking: SandboxNetworking = {
    getPortUrl: async (port: number): Promise<string | null> => (await this._previewGrant(port))?.url ?? null,
  };

  /**
   * A cookie that signs a browser you control, such as an agent's own
   * browser, in to a port for an hour, so it opens the port's URL without
   * signing in. Never share it.
   *
   * `null` in the same cases as `networking.getPortUrl()`.
   */
  async getPortAuthCookie(port: number): Promise<SandboxPortAuthCookie | null> {
    return (await this._previewGrant(port))?.cookie ?? null;
  }

  private async _previewGrant(port: number): Promise<{ url: string; cookie: SandboxPortAuthCookie } | null> {
    if (!Number.isInteger(port) || port < 1 || port > 65_535 || port === E2B_CONTROL_PORT) return null;
    const sandboxId = this.sandboxId;
    if (!sandboxId) return null;
    try {
      // The proxy builds the address for the sandbox's region. The one-time
      // sign-in link it comes with isn't needed here: it's single-use and
      // expires after a minute, so dropping it costs nothing.
      const response = await this._request(`/sandbox/${encodeURIComponent(sandboxId)}/preview-grants`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ port }),
      });
      const { url, cookie } = (await response.json()) as { url: string; cookie: SandboxPortAuthCookie };
      return { url: `${new URL(url).origin}/`, cookie };
    } catch (error) {
      if (error instanceof PlatformApiError && error.status === 410) {
        // Destroyed upstream: drop its state, unless a new sandbox replaced it
        // meanwhile. Under reattach 'required' the id is kept (see _clearDestroyedState).
        if (this._sandboxId === sandboxId) this._clearDestroyedState();
        return null;
      }
      // A platform that doesn't serve previews yet.
      if (error instanceof PlatformApiError && error.status === 404) return null;
      throw error;
    }
  }

  private readonly _client: PlatformClient;
  private readonly _environmentId: string;
  private _sandboxId?: string;
  private readonly _reattach: 'best-effort' | 'required';
  private readonly _seedCheckpointName?: string;
  private _templateDefinition?: SerializedSandboxTemplate;
  private _templateBuildEnvs?: Record<string, string>;
  private readonly _template?: PlatformSandboxTemplate;
  private _templateResolutionInFlight?: Promise<void>;
  private readonly _idleTimeoutMinutes?: number;
  private readonly _templateBuildTimeoutMs: number;
  private readonly _networkIsolation?: PlatformSandboxNetworkIsolation;
  private readonly _publicPorts?: boolean;
  private readonly _env: Record<string, string>;
  private readonly _timeout?: number;
  private readonly _computerEnabled: boolean;
  private _platformComputer?: PlatformComputer;
  private readonly _instructionsOverride?: InstructionsOption;
  private _createdAt: Date | null = null;
  private readonly _e2bFilesFactory: E2BFilesFactory;
  /** Files handle for the current lease, rebuilt whenever the lease changes. */
  private _e2bFiles: { lease: CachedExecLease; files: E2BFiles } | null = null;
  private readonly _e2bCommandsFactory: E2BCommandsFactory;
  private _e2bCommands: { lease: CachedExecLease; commands: CommandsApi } | null = null;
  private _filesystem?: PlatformSandboxFilesystem;
  /**
   * Cached exec lease for this sandbox. `null` before the first exec and
   * after {@link destroy}. Refreshed when `expiresAt - LEASE_REFRESH_MARGIN_MS < now`
   * (see {@link _ensureLease}); a lease without a disclosed `expiresAt`
   * is refreshed on every call.
   */
  private _lease: CachedExecLease | null = null;
  /** Which sandbox a keep-awake lease holds running, and until when, so repeat commands on it skip the request. */
  private _awake?: { sandboxId: string; until: number };
  /** Kept after `_lease` is dropped, so a transport error can still name the endpoint. */
  private _lastWsEndpoint = '';
  /**
   * In-flight mint request; concurrent `_ensureLease` callers on a cold or
   * near-expiry cache all await this single promise so we don't burn N
   * `POST /exec-lease` round-trips when the sandbox is doing N parallel execs.
   * Cleared (regardless of success or failure) when the request settles.
   */
  private _leaseInFlight: Promise<CachedExecLease> | null = null;
  /**
   * In-flight `captureCheckpoint()` request. Concurrent callers on the same
   * instance coalesce onto this single promise so we don't burn N `POST
   * /checkpoint` round-trips when the fleet fires several turn-end captures
   * before the first one resolves. Cleared when the request settles.
   */
  private _captureInFlight: Promise<CaptureCheckpointResult> | null = null;

  constructor(options: PlatformSandboxOptions = {}) {
    super({
      ...options,
      name: 'PlatformSandbox',
      // No default timeout for spawned processes: a dev server is meant to
      // keep running. `timeout` bounds executeCommand (spawn + wait, from the base class).
      processes: new PlatformCommandsProcessManager(),
    });
    this.id = options.id ?? this.generateId();
    this._client = new PlatformClient(options);
    this._computerEnabled = options.computer === true && experimentalComputerEnabled();
    if (this._computerEnabled) {
      const template = options.template;
      // The desktop env is set at create time from the template's desktop op, so a checkpoint alone is not enough.
      if (template === undefined) {
        throw new Error('PlatformSandbox computer needs a template with the desktop: template: Template().desktop()');
      }
      // A resolver is checked lazily: without `.desktop()` the first computer call reports a missing desktop.
      if (
        typeof template !== 'function' &&
        !serializeSandboxTemplate(template).operations.some(op => op.method === 'desktop')
      ) {
        throw new Error('PlatformSandbox computer needs the desktop in its template: add .desktop() to the template');
      }
      this.computer = createLazyPlatformComputer(
        {
          exec: (command, args, opts) => this.executeCommand(command, args, { timeout: opts.timeout, env: opts.env }),
          viewerUrl: async () => {
            const base = await this.networking.getPortUrl(COMPUTER_VIEWER_PORT);
            if (!base) return null;
            const url = new URL('vnc.html', base);
            url.searchParams.set('autoconnect', '1');
            url.searchParams.set('resize', 'scale');
            url.searchParams.set('path', 'websockify');
            return url.toString();
          },
          template: template !== undefined && typeof template !== 'function' ? 'builder' : 'prebuilt',
        },
        computer => (this._platformComputer = computer),
      );
    }
    this._environmentId = options.environmentId ?? process.env.MASTRA_ENVIRONMENT_ID ?? '';
    if (!this._environmentId && !options.sandboxId) throw new Error('environmentId is required');
    this._sandboxId = options.sandboxId;
    this._reattach = options.reattach ?? 'best-effort';
    this._seedCheckpointName = options.seedCheckpointName;
    this._template = options.template;
    this._idleTimeoutMinutes = options.idleTimeoutMinutes;
    const buildTimeout = options.templateBuildTimeoutMs ?? DEFAULT_TEMPLATE_BUILD_TIMEOUT_MS;
    if (!Number.isFinite(buildTimeout) || buildTimeout < 0) {
      throw new Error('templateBuildTimeoutMs must be a non-negative finite number');
    }
    this._templateBuildTimeoutMs = buildTimeout;
    this._networkIsolation = options.networkIsolation;
    this._publicPorts = options.publicPorts;
    this._env = options.env ?? {};
    this._timeout = options.timeout;
    this.defaultCommandTimeout = options.timeout;

    // A background process with no timeout lets the sandbox sleep, but a command
    // run to completion has a caller waiting on it: wake the sandbox and keep waiting.
    const runToCompletion = this.executeCommand;
    const runOrWake: typeof runToCompletion = async (command, args, opts) => {
      try {
        return await runToCompletion(command, args, opts);
      } catch (error) {
        if (!(error instanceof SandboxError && error.code === 'SANDBOX_ASLEEP')) throw error;
        const pid = String(error.details?.pid);
        const handle = await this.processes.get(pid);
        if (!handle) throw error;
        try {
          for (;;) {
            try {
              // Spawn-time output callbacks are still attached, so output keeps streaming.
              const result = await handle.wait({ abortSignal: opts?.abortSignal });
              // Same as the base: stop anything the command left running before returning.
              if (handle.exitCode === undefined) await handle.kill();
              return { ...result, command: handle.command };
            } catch (again) {
              if (!(again instanceof SandboxError && again.code === 'SANDBOX_ASLEEP')) throw again;
            }
          }
        } finally {
          this.processes.release(pid);
        }
      }
    };
    // A sandbox that stops answering can hold a request open far past the command's own
    // limit, so give up shortly after that limit and report the sandbox as unresponsive.
    // Starting the sandbox (provisioning, setup) doesn't count against the limit.
    this.executeCommand = async (command, args, opts) => {
      const limit = opts?.timeout ?? this._timeout;
      if (limit) await this.ensureRunning();
      const giveUp = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const unanswered = new Promise<never>((_, reject) => {
        if (!limit) return;
        timer = setTimeout(() => {
          reject(
            new SandboxUnresponsiveError(
              `The sandbox didn't respond within ${Math.round((limit + UNRESPONSIVE_GRACE_MS) / 1000)}s, past the command's ${Math.round(limit / 1000)}s limit.`,
            ),
          );
          giveUp.abort();
        }, limit + UNRESPONSIVE_GRACE_MS);
      });
      const abortSignal = opts?.abortSignal ? AbortSignal.any([opts.abortSignal, giveUp.signal]) : giveUp.signal;
      const run = runOrWake(command, args, limit ? { ...opts, abortSignal } : opts);
      run.catch(() => {});
      try {
        return await Promise.race([run, unanswered]);
      } catch (error) {
        if (isUnresponsiveSandboxError(error)) {
          throw new SandboxUnresponsiveError(error.message, { cause: error });
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    };
    this._instructionsOverride = options.instructions;
    this._e2bFilesFactory = options.e2bFilesFactory ?? e2bFilesForLease;
    this._e2bCommandsFactory = options.e2bCommandsFactory ?? commandsForLease;
  }

  private generateId(): string {
    return `platform-sandbox-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  private _failIfReattachRequired(reason: string, cause?: unknown): void {
    if (this._reattach !== 'required') return;
    throw new SandboxError(
      `Platform sandbox ${this._sandboxId} could not be reattached (${reason}); refusing to provision a replacement because reattach is 'required'. Clear the persisted sandboxId to start a fresh sandbox.`,
      'SANDBOX_REATTACH_FAILED',
      {
        provider: 'platform',
        sandboxId: this._sandboxId,
        logicalId: this.id,
        reason,
        ...(cause !== undefined && { cause }),
      },
    );
  }

  private _request(path: string, options: PlatformRequestOptions = {}): Promise<Response> {
    return this._client.request(path, options);
  }

  /**
   * Construct a sibling {@link PlatformSandbox} that inherits this sandbox's
   * credentials and defaults (access token, project, environment, network
   * isolation, timeout, instructions, env, idle timeout) with per-instance
   * overrides from `options`.
   *
   * Performs no I/O and does not require this sandbox to be started — the
   * returned sandbox is not started and provisions (or reattaches, when
   * `sandboxId` is set) on its own `start()`. Use it when one configured
   * sandbox acts as the template for a fleet of independent sandboxes
   * (e.g. one per project).
   */
  clone(options: SandboxCloneOptions = {}): PlatformSandbox {
    // The proxy hashes `body.id` on POST /sandbox to look up a prior
    // checkpoint. A stable `checkpointName` is only useful if it round-trips
    // to `body.id`, so route it through the sandbox id when the caller
    // didn't pick one explicitly. Without this, every clone gets a random
    // id and no boot ever hits its captured checkpoint (see
    // issue-platform-sandbox-clone-drops-checkpoint-name.md).
    const id = options.id ?? options.checkpointName;
    const seedCheckpointName = options.seedCheckpointName ?? options.checkpointName ?? this._seedCheckpointName;
    const clone = new PlatformSandbox({
      ...(id !== undefined && { id }),
      accessToken: this._client.accessToken,
      projectId: this._client.projectId,
      actingUserId: options.actingUserId ?? this._client.actingUserId,
      ...(this._client.sessionId !== undefined && { sessionId: this._client.sessionId }),
      ...(this._client.threadId !== undefined && { threadId: this._client.threadId }),
      fetch: this._client.fetch,
      environmentId: this._environmentId,
      ...(options.sandboxId !== undefined && { sandboxId: options.sandboxId }),
      reattach: this._reattach,
      ...(seedCheckpointName !== undefined && { seedCheckpointName }),
      ...(this._template !== undefined && { template: this._template }),
      idleTimeoutMinutes: options.idleTimeoutMinutes ?? this._idleTimeoutMinutes,
      templateBuildTimeoutMs: this._templateBuildTimeoutMs,
      ...(this._networkIsolation !== undefined && { networkIsolation: this._networkIsolation }),
      ...(this._publicPorts !== undefined && { publicPorts: this._publicPorts }),
      env: options.env ?? this._env,
      ...(this._timeout !== undefined && { timeout: this._timeout }),
      ...(this._instructionsOverride !== undefined && { instructions: this._instructionsOverride }),
      e2bFilesFactory: this._e2bFilesFactory,
      e2bCommandsFactory: this._e2bCommandsFactory,
      ...(this._computerEnabled && { computer: true }),
    });
    clone._templateDefinition = this._templateDefinition ? structuredClone(this._templateDefinition) : undefined;
    clone._templateBuildEnvs = this._templateBuildEnvs ? { ...this._templateBuildEnvs } : undefined;
    return clone;
  }

  /**
   * Start the sandbox: reattach to a known provider `sandboxId` when one is
   * set and still live, otherwise provision a fresh sandbox via the proxy.
   *
   * Concurrent-caller coalescing lives in the `MastraSandbox` base class
   * (constructor-wrapped `start()`): joined callers share one attempt and
   * observe its result; the in-flight slot is cleared on settle so a failed
   * attempt is not a permanent latch.
   *
   * Reports `outcome: 'connected'` on reattach and `outcome: 'created'` on provision.
   * Note: a `POST /sandbox` seeded from an id-keyed checkpoint is still a
   * fresh VM and reports `outcome: 'created'`.
   */
  async start(): Promise<SandboxStartResult> {
    return this._attach();
  }

  /** Reattach or provision without the base class's start hooks; `restart()` uses it on a stuck sandbox. */
  private async _attach(): Promise<SandboxStartResult> {
    const startedAt = Date.now();
    if (this._sandboxId) {
      try {
        const requestStartedAt = Date.now();
        const response = await this._request(`/sandbox/${encodeURIComponent(this._sandboxId)}`);
        const requestMs = Date.now() - requestStartedAt;
        const json = (await response.json()) as CreateSandboxResponse;
        // A destroyed record (idle GC, manual delete) is not reattachable —
        // treat it like a missing sandbox so we fall through to a fresh
        // provision instead of pointing exec at a dead resource.
        if (!json.destroyedAt) {
          this._createdAt = json.createdAt ? new Date(json.createdAt) : new Date();
          // Reattach responses never carry templatePending — the field is
          // set only by the create route. Leave the instance's value alone.
          this._logStartComplete(json.id, startedAt, requestMs, 'reattach');
          return { outcome: 'connected' };
        }
        this._failIfReattachRequired('destroyed');
        this._sandboxId = undefined;
      } catch (error) {
        // 404: the proxy never issued this id. 410: it did, and has since
        // marked the record destroyed (idle GC, manual delete). Neither is
        // reattachable; both fall through to a fresh provision.
        if (!(error instanceof PlatformApiError) || (error.status !== 404 && error.status !== 410)) throw error;
        this._failIfReattachRequired(String(error.status), error);
        this._sandboxId = undefined;
      }
    }

    if (!this._environmentId) throw new Error('environmentId is required');

    await this._prepareLazyTemplate();

    const createBody = () =>
      JSON.stringify({
        // Sent so the platform can associate the provisioned resource with a
        // caller-stable identifier (used for opt-in checkpoint recovery). The
        // platform treats it as an advisory key: unknown values fall through
        // to a fresh sandbox, matching pre-existing behavior.
        id: this.id,
        seedCheckpointName: this._seedCheckpointName,
        templateDefinition: this._templateDefinition,
        templateBuildEnvs: this._templateBuildEnvs,
        environmentId: this._environmentId,
        idleTimeoutMinutes: this._idleTimeoutMinutes,
        networkIsolation: this._networkIsolation,
        publicPorts: this._publicPorts,
        env: this._env,
      });
    // Provisioning is observed to fail intermittently with proxy 500s while
    // the provider is under load. A create either succeeds (201) or fails
    // without allocating a caller-visible resource, so retrying transient
    // 5xx responses with a short backoff is safe and keeps a single flaky
    // window from killing the caller's whole workflow.
    //
    // Template builds never block a create anymore: the proxy always returns
    // a running sandbox on the best available fallback (a prior member of the
    // same template family if one exists, otherwise the provider base
    // template) and surfaces `templatePending` in the 201 body describing the
    // build that continues in the background. The exception is a template
    // whose credential source setup must run before boot: the proxy answers
    // 503 `sandbox_template_building` with `Retry-After` until it is ready,
    // and we poll for that (without spending transient attempts) up to
    // `templateBuildTimeoutMs`. `sandbox_template_failed` is final.
    let json: CreateSandboxResponse;
    const requestStartedAt = Date.now();
    const buildDeadline = requestStartedAt + this._templateBuildTimeoutMs;
    // Set once the proxy reports a building template; later polls must finish before the deadline.
    let building: PlatformApiError | undefined;
    for (let attempt = 1; ;) {
      const remaining = buildDeadline - Date.now();
      if (building && remaining <= 0) throw building;
      const capped = building ? new AbortController() : undefined;
      const capTimer =
        capped && setTimeout(() => capped.abort(building), Math.min(remaining, DEFAULT_REQUEST_TIMEOUT_MS));
      try {
        const response = await this._request('/sandbox', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: createBody(),
          ...(capped && { signal: capped.signal }),
        });
        // Read the body under the same cap; a failure here is final, never a replayed create.
        json = (await response.json()) as CreateSandboxResponse;
        break;
      } catch (error) {
        if (building && error === building) throw error;
        if (!(error instanceof PlatformApiError)) throw error;
        if (error.code === 'sandbox_template_building') {
          building = error;
          const remaining = buildDeadline - Date.now();
          if (remaining <= 0) throw error;
          const delay = Math.min(
            Math.max(error.retryAfterMs ?? TEMPLATE_BUILD_POLL_MS, 1_000),
            TEMPLATE_BUILD_MAX_POLL_MS,
            remaining,
          );
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }
        const transient = error.status >= 500 && error.code !== 'sandbox_template_failed';
        if (!transient || attempt >= CREATE_MAX_ATTEMPTS) throw error;
        const backoff = CREATE_RETRY_BASE_DELAY_MS * attempt;
        await new Promise(resolve =>
          setTimeout(resolve, building ? Math.min(backoff, Math.max(buildDeadline - Date.now(), 0)) : backoff),
        );
        attempt++;
      } finally {
        clearTimeout(capTimer);
      }
    }
    const requestMs = Date.now() - requestStartedAt;
    this._sandboxId = json.id;
    // A new VM: its desktop has not been checked yet.
    this._platformComputer?.resetReadiness();
    this._createdAt = json.createdAt ? new Date(json.createdAt) : new Date();
    this.templatePending = json.templatePending;
    this._logStartComplete(json.id, startedAt, requestMs, 'provision');
    return { outcome: 'created' };
  }

  private async _prepareLazyTemplate(): Promise<void> {
    if (this._templateDefinition !== undefined || this._template === undefined) return;
    if (!this._templateResolutionInFlight) {
      const attempt = this._resolveTemplate();
      this._templateResolutionInFlight = attempt.finally(() => {
        this._templateResolutionInFlight = undefined;
      });
    }
    await this._templateResolutionInFlight;
  }

  private async _resolveTemplate(): Promise<void> {
    try {
      const resolved = typeof this._template === 'function' ? await this._template() : this._template;
      if (!resolved) return;
      this._templateDefinition = serializeSandboxTemplate(resolved);
      this._templateBuildEnvs = getSandboxTemplateBuildEnvs(resolved);
    } catch (error) {
      this.logger.warn(
        `Platform sandbox template resolution failed; using provider default template: ${String(error)}`,
      );
    }
  }

  /**
   * One timing summary per completed `start()` — the whole
   * `PlatformSandbox`-visible boot in a single greppable line.
   *
   * `requestMs` is the proxy round-trip (`GET /sandbox/:id` on reattach,
   * `POST /sandbox` including transient-5xx retries on provision) — a black
   * box from this side that rolls up the proxy's provider calls.
   */
  private _logStartComplete(sandboxId: string, startedAt: number, requestMs: number, mode: string): void {
    this.logger.info('platform-workspace start complete', {
      sandboxId,
      sessionId: this._client.sessionId,
      mode,
      totalMs: Date.now() - startedAt,
      requestMs,
      // Only a provision ran the template; on reattach the stored definition
      // is whatever this instance provisioned earlier, not what is running.
      ...(mode === 'provision' && this._templateDefinition
        ? {
            templateHash: templateHash(this._templateDefinition),
            // `exact` means the proxy booted the requested build. `pending`
            // means it booted a prior family build or the base image while
            // that build runs; the proxy does not say which of the two.
            templateBoot: this.templatePending ? 'pending' : 'exact',
            ...(this.templatePending ? { pendingTemplateId: this.templatePending.templateId } : {}),
          }
        : {}),
    });
  }

  /**
   * Stop this process's use of the sandbox without touching the remote one.
   *
   * Nothing is sent to workspace-proxy. The VM keeps running and idles out
   * under the environment's own idle policy, the recovery checkpoint stays,
   * and `_sandboxId` is kept so a later `start()` on this instance, or on a
   * new instance constructed with the same `id` or `sandboxId`, reattaches
   * instead of provisioning. `Mastra.shutdown()` stops every registered
   * workspace on SIGINT; releasing the VM here would destroy every live
   * session on a host restart. Use {@link destroy} to release the VM.
   *
   * Any in-flight capture is awaited first so the checkpoint reflects the
   * latest disk state the caller asked for.
   */
  async stop(): Promise<void> {
    // Never rethrow: a failing capture must not block stop; the proxy's
    // safety-net refresh timer is a fallback for the checkpoint state.
    if (this._captureInFlight) {
      await this._captureInFlight.catch(error => {
        this.logger.warn(`stop(): failed to flush in-flight capture before stop:`, error);
      });
    }
    // Drop only what is tied to this process: the exec lease. The next exec
    // mints a fresh one.
    this._lease = null;
    this._platformComputer?.resetReadiness();
  }

  /**
   * Destroy the sandbox.
   *
   * Kills the VM. Idle sandboxes pause and resume in place, so the sandbox
   * itself is the persistent thing; any snapshot a caller captured on
   * purpose is the caller's to manage. An in-flight capture is dropped
   * rather than awaited.
   */
  async destroy(): Promise<void> {
    if (!this._sandboxId) return;
    this._captureInFlight = null;
    await this._request(`/sandbox/${encodeURIComponent(this._sandboxId)}`, { method: 'DELETE' });
    // Clear local state so a subsequent start() creates a fresh remote sandbox
    // instead of taking the reattach branch and pointing exec at a deleted resource.
    this._sandboxId = undefined;
    this._createdAt = null;
    // Drop the exec lease with the sandbox — the JWT is tied to the provider
    // instance id and would be rejected against a fresh one.
    this._lease = null;
    this._awake = undefined;
  }

  /**
   * Reboot the sandbox, keeping its files.
   *
   * Running processes and memory are dropped; files on disk are kept. Works
   * when the sandbox is too busy to answer commands. Rejects with a
   * {@link PlatformApiError} (410) when the sandbox is gone.
   *
   * An instance that hasn't started yet (a new server process, say) first
   * finds its sandbox through the proxy by its `id`. That skips the start
   * hooks, which would run commands on a sandbox that may not answer.
   */
  async restart(): Promise<void> {
    if (!this._sandboxId) await this._attach();
    const sandboxId = this._sandboxId;
    if (!sandboxId) throw new Error('The sandbox could not be found to restart it.');
    await this._request(`/sandbox/${encodeURIComponent(sandboxId)}/restart`, { method: 'POST' });
    // The exec lease was minted for the sandbox before the reboot; the next exec mints a fresh one.
    this._lease = null;
    this._awake = undefined;
    // The reboot starts a new desktop: check it again before the next computer action.
    this._platformComputer?.resetReadiness();
    (this.processes as PlatformCommandsProcessManager)._handleSandboxRestart();
  }

  /** Persist the configured recovery checkpoint when available. */
  async snapshot(): Promise<void> {
    await this.captureCheckpoint();
  }

  /** Snapshots persist real checkpoints that can seed future sandboxes. */
  readonly supportsCheckpoints: boolean = true;

  /**
   * Capture the sandbox's checkpoint on demand, outside any refresh timer the
   * workspace-proxy owns internally.
   *
   * Intended for callers (e.g. a factory-side scheduler) that want to refresh
   * the recovery checkpoint at semantic moments — turn end, session-idle,
   * pre-teardown — rather than only just before the upstream's idle destroy.
   *
   * Both `captured` and `coalesced` carry the checkpoint name inline so the
   * caller can persist a session→checkpoint binding atomically with the
   * awaited capture.
   *
   * Skip semantics:
   *  - Not started (no `_sandboxId`): returns `{ status: 'skipped', reason:
   *    'sandbox-not-running' }` without a round-trip.
   *  - Upstream 410 (workspace-proxy reports the sandbox is already
   *    destroyed): returns the same `sandbox-not-running` skip so the
   *    discriminant matches the pre-flight case. Local state
   *    (`_sandboxId`, `_lease`) is cleared as a side
   *    effect so the next `start()` provisions fresh instead of reattaching
   *    to a dead id; under `reattach: 'required'` the id is kept and that
   *    `start()` throws instead (see `_clearDestroyedState`). The diagnostic
   *    distinction (pre-flight vs post-hoc) is preserved in log level: debug
   *    for the expected pre-flight skip, warn for the surprise upstream
   *    destroy.
   *
   * Concurrent callers on the same instance coalesce onto a single in-flight
   * `POST /checkpoint` so N simultaneous turn-end fires (e.g. several tabs)
   * do not each round-trip the proxy. Both the originator and joiners
   * receive `{ status: 'coalesced', ... }` for the joined result — the
   * outer contract does not distinguish who started the request, only that
   * one upstream capture was made.
   *
   * Never throws for expected outcomes. Transport failures (5xx, 4xx other
   * than 410) propagate as {@link PlatformApiError}; a 410 is normalized
   * to a skip as described above.
   */
  async captureCheckpoint(): Promise<CaptureCheckpointResult> {
    if (!this._sandboxId) {
      this.logger.debug(`captureCheckpoint skipped: sandbox not running (local pre-flight, id=${this.id})`);
      return { status: 'skipped', reason: 'sandbox-not-running' };
    }

    if (this._captureInFlight) {
      return this._captureInFlight;
    }

    const sandboxId = this._sandboxId;
    const capture = this._doCaptureCheckpoint(sandboxId).finally(() => {
      if (this._captureInFlight === capture) {
        this._captureInFlight = null;
      }
    });
    this._captureInFlight = capture;
    return capture;
  }

  /**
   * The single `POST /checkpoint` attempt behind {@link captureCheckpoint}.
   *
   * Split out so the coalescing wrapper can install a shared in-flight
   * promise without inlining the transport + response-mapping logic.
   * Joined callers observe `{ status: 'coalesced', ... }` — the initiator
   * sees the underlying `captured` / `coalesced` / `skipped` result the
   * proxy returned.
   */
  private async _doCaptureCheckpoint(sandboxId: string): Promise<CaptureCheckpointResult> {
    let response: Response;
    try {
      response = await this._request(`/sandbox/${encodeURIComponent(sandboxId)}/checkpoint`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: this.id }),
      });
    } catch (error) {
      if (error instanceof PlatformApiError && error.status === 410) {
        this.logger.warn(`captureCheckpoint skipped: sandbox destroyed upstream (proxy 410, sandboxId=${sandboxId})`);
        this._clearDestroyedState();
        return { status: 'skipped', reason: 'sandbox-not-running' };
      }
      throw error;
    }
    const json = (await response.json()) as { checkpointName: string; status: 'captured' | 'coalesced' | 'skipped' };
    if (json.status === 'skipped') {
      // Proxy's own `skipped` means the upstream sandbox is already
      // destroyed — same actionable outcome as a 410, so normalize to
      // the same discriminant and drop the same local state.
      this.logger.warn(
        `captureCheckpoint skipped: sandbox destroyed upstream (proxy reported skipped, sandboxId=${sandboxId})`,
      );
      this._clearDestroyedState();
      return { status: 'skipped', reason: 'sandbox-not-running' };
    }
    return { status: json.status, checkpointName: json.checkpointName };
  }

  /**
   * Drop the local state tied to a sandbox the upstream has already
   * destroyed: its lease and creation time. With `reattach: 'best-effort'`
   * the id goes too, like `destroy()` minus the outbound DELETE, so the next
   * `_start()` provisions a fresh sandbox. With `reattach: 'required'` the id
   * is kept, because forgetting it is what would let that `_start()`
   * provision; it checks the same id again and throws `SANDBOX_REATTACH_FAILED`.
   *
   * Also resets `status` to `'pending'` so a subsequent `_start()` on this
   * reused instance runs again instead of short-circuiting on the cached
   * `'running'` state (see `MastraSandbox._start`).
   */
  private _clearDestroyedState(): void {
    if (this._reattach !== 'required') this._sandboxId = undefined;
    this._createdAt = null;
    this._lease = null;
    this._awake = undefined;
    this.status = 'pending';
  }

  /**
   * Return a cached exec lease, minting a fresh one when the cache is empty
   * or the JWT is within {@link LEASE_REFRESH_MARGIN_MS} of `expiresAt`.
   *
   * Callers are expected to be on the "sandbox is running" path; we don't
   * re-check `_sandboxId` here because `executeCommand` already gated on it.
   */
  private async _ensureLease(): Promise<CachedExecLease> {
    const now = Date.now();
    // Cache hit only when we know the expiry AND we're comfortably before it.
    // A null `expiresAtMs` means the provider didn't disclose a TTL — treat
    // that as "refresh every call" rather than "cache forever", so a token
    // that turns out to be short-lived can't wedge the sandbox until restart.
    if (this._lease && this._lease.expiresAtMs !== null && this._lease.expiresAtMs - LEASE_REFRESH_MARGIN_MS > now) {
      return this._lease;
    }
    // Coalesce concurrent mints on a cold/expired cache.
    if (this._leaseInFlight) return this._leaseInFlight;
    if (!this._sandboxId) throw new SandboxNotReadyError(this.id);
    const inFlight = this._mintLease(this._sandboxId);
    this._leaseInFlight = inFlight;
    try {
      return await inFlight;
    } finally {
      // Clear on both success and failure so a failed mint doesn't wedge
      // future callers into awaiting the same rejected promise forever.
      if (this._leaseInFlight === inFlight) this._leaseInFlight = null;
    }
  }

  /**
   * Commands run straight against the sandbox, so they never push back its idle
   * deadline: without this, a command that runs longer than the idle timeout is
   * paused partway through. Minting a lease with `timeoutMs` keeps the sandbox
   * running until the command's limit plus one idle timeout. Commands without a
   * limit (dev servers) are left to sleep with the sandbox.
   */
  async [keepAwakeFor](timeoutMs: number | undefined): Promise<void> {
    const idleMs = this._idleTimeoutMinutes != null ? this._idleTimeoutMinutes * 60_000 : DEFAULT_IDLE_TIMEOUT_MS;
    if (!timeoutMs || timeoutMs <= idleMs) return;
    await this.ensureRunning();
    if (!this._sandboxId) return;
    // An earlier keep-awake already covers this command's limit on this same sandbox: skip the round trip.
    if (this._awake?.sandboxId === this._sandboxId && Date.now() + timeoutMs <= this._awake.until) return;
    try {
      const keepMs = Math.min(timeoutMs + idleMs, MAX_KEEP_AWAKE_MS);
      const mintedAt = Date.now();
      await this._mintLease(this._sandboxId, keepMs);
      this._awake = { sandboxId: this._sandboxId, until: mintedAt + keepMs };
    } catch {
      // Best effort: the command still runs, and its own lease reports a sandbox
      // that's gone or unreachable as the usual typed errors.
    }
  }

  private async _mintLease(sandboxId: string, timeoutMs?: number): Promise<CachedExecLease> {
    const response = await this._request(`/sandbox/${encodeURIComponent(sandboxId)}/exec-lease`, {
      method: 'POST',
      ...(timeoutMs !== undefined && {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ timeoutMs }),
      }),
    });
    const json = (await response.json()) as ExecLeaseResponse;
    const expiresAtMs = json.expiresAt ? Date.parse(json.expiresAt) : null;
    const lease: CachedExecLease = {
      sandboxId: json.sandboxId,
      providerResourceId: json.providerResourceId,
      jwt: json.jwt,
      wsEndpoint: json.wsEndpoint,
      expiresAt: json.expiresAt,
      // Guard against `Date.parse` returning NaN for malformed values by
      // treating them as "no expiry known", which forces a mint every call
      // rather than silently caching a broken lease forever.
      expiresAtMs: expiresAtMs !== null && !Number.isNaN(expiresAtMs) ? expiresAtMs : null,
    };
    this._lease = lease;
    this._lastWsEndpoint = lease.wsEndpoint;
    return lease;
  }

  /**
   * The sandbox's disk through E2B's files API, called directly on the VM with
   * the same lease `executeCommand` uses. Paths are absolute inside the
   * sandbox and are not confined to any root.
   */
  get filesystem(): PlatformSandboxFilesystem {
    this._filesystem ??= new PlatformSandboxFilesystem({
      id: this.id,
      withFiles: (operation, fn) => this._withE2BFiles(operation, fn),
      // A sandbox without a configured timeout would let a hung `cp` block forever.
      // Sent once either way: a dropped stream reattaches to the running script, it never reruns it.
      runCommand: async script => {
        const processes = this.processes as PlatformCommandsProcessManager;
        const handle = await processes[spawnFileCommand](`sh -c ${shellQuote(script)}`, {
          timeout: this._timeout ?? FILE_COMMAND_TIMEOUT_MS,
          stdinMode: 'ignore',
        });
        try {
          return await handle.wait();
        } finally {
          processes.release(handle.pid);
        }
      },
    });
    return this._filesystem;
  }

  /**
   * Run a filesystem operation against the VM through the files API. Each
   * files call that envd rejects for its token is retried once with a fresh
   * lease: the rejection proves that call did nothing, and the calls before it
   * already succeeded, so nothing is replayed. Any other failure is thrown
   * unchanged. A dead sandbox or a broken transport also drops the cached
   * lease, so the next operation re-mints it and learns about a destroyed
   * sandbox (410) the same way `executeCommand` does.
   */
  private async _withE2BFiles<T>(operation: string, fn: (files: E2BFiles) => Promise<T>): Promise<T> {
    await this.ensureRunning();
    if (!this._sandboxId) throw new SandboxNotReadyError(this.id);
    let current = await this._filesHandle(operation, 1);
    const call = async <R>(invoke: (files: E2BFiles) => Promise<R>): Promise<R> => {
      try {
        return await invoke(current.files);
      } catch (error) {
        if (error instanceof AuthenticationError) {
          if (this._lease === current.lease) this._lease = null;
          current = await this._filesHandle(operation, 2);
          try {
            return await invoke(current.files);
          } catch (retryError) {
            if (isBrokenSandboxError(retryError) && this._lease === current.lease) this._lease = null;
            throw retryError;
          }
        }
        if (isBrokenSandboxError(error) && this._lease === current.lease) this._lease = null;
        throw error;
      }
    };
    return fn({
      read: (path, opts) => call(files => files.read(path, opts)),
      write: (path, data) => call(files => files.write(path, data)),
      list: (path, opts) => call(files => files.list(path, opts)),
      makeDir: path => call(files => files.makeDir(path)),
      rename: (oldPath, newPath) => call(files => files.rename(oldPath, newPath)),
      remove: path => call(files => files.remove(path)),
      getInfo: path => call(files => files.getInfo(path)),
    });
  }

  /** The files handle for the current lease, rebuilt only when the lease changes. */
  private async _filesHandle(
    operation: string,
    attempts: number,
  ): Promise<{ lease: CachedExecLease; files: E2BFiles }> {
    const lease = await this._fileLease(operation, attempts);
    if (this._e2bFiles?.lease !== lease) this._e2bFiles = { lease, files: this._e2bFilesFactory(lease) };
    return this._e2bFiles;
  }

  /**
   * Run `fn` against envd's commands API with the current lease, the way
   * {@link _withE2BFiles} runs files calls: one retry, only after an
   * `AuthenticationError` proves the call never ran, so a spawn or kill is
   * never replayed. Each call fetches the lease again, so a process started
   * under one lease is stopped with whichever lease is current.
   */
  async [withCommands]<T>(operation: CommandsApiOperation, fn: (commands: CommandsApi) => Promise<T>): Promise<T> {
    await this.ensureRunning();
    if (!this._sandboxId) throw new SandboxNotReadyError(this.id);
    let current = await this._commandsHandle(operation, 1);
    const call = async <R>(invoke: (commands: CommandsApi) => Promise<R>): Promise<R> => {
      try {
        return await invoke(current.commands);
      } catch (error) {
        if (error instanceof AuthenticationError) {
          if (this._lease === current.lease) this._lease = null;
          current = await this._commandsHandle(operation, 2);
          try {
            return await invoke(current.commands);
          } catch (retryError) {
            if (isBrokenSandboxError(retryError) && this._lease === current.lease) this._lease = null;
            throw retryError;
          }
        }
        if (isBrokenSandboxError(error) && this._lease === current.lease) this._lease = null;
        throw error;
      }
    };
    return fn({
      run: (command, opts) => call(commands => commands.run(command, opts)),
      connect: (pid, opts) => call(commands => commands.connect(pid, opts)),
      list: () => call(commands => commands.list()),
      kill: pid => call(commands => commands.kill(pid)),
      sendStdin: (pid, data) => call(commands => commands.sendStdin(pid, data)),
    });
  }

  /** The commands handle for the current lease, rebuilt only when the lease changes. */
  private async _commandsHandle(
    operation: string,
    attempts: number,
  ): Promise<{ lease: CachedExecLease; commands: CommandsApi }> {
    const lease = await this._fileLease(`processes.${operation}`, attempts, '');
    if (this._e2bCommands?.lease !== lease) this._e2bCommands = { lease, commands: this._e2bCommandsFactory(lease) };
    return this._e2bCommands;
  }

  /**
   * `_ensureLease`, with a 410 handled the same way `_runDirectExec` handles it,
   * including throwing `SANDBOX_REATTACH_FAILED` and keeping the id under
   * `reattach: 'required'`.
   */
  private async _fileLease(operation: string, attempts: number, prefix = 'filesystem.'): Promise<CachedExecLease> {
    try {
      return await this._ensureLease();
    } catch (error) {
      if (error instanceof PlatformApiError && error.status === 410) {
        this._lease = null;
        this.status = 'stopped';
        this._failIfReattachRequired('410', error);
        const priorSandboxId = this._sandboxId;
        this._sandboxId = undefined;
        throw new SandboxDestroyedError(
          `Sandbox ${priorSandboxId ?? '(unknown)'} was destroyed; /exec-lease returned 410`,
          { ...(priorSandboxId && { sandboxId: priorSandboxId }), command: `${prefix}${operation}`, attempts },
        );
      }
      throw error;
    }
  }

  [leaseEndpoint](): string {
    return this._lastWsEndpoint;
  }

  /**
   * Whether a dropped stream means the sandbox went to sleep. Asks the proxy,
   * which doesn't wake it; an older proxy that can't say counts as awake.
   */
  async [isAsleep](error: unknown): Promise<boolean> {
    if (error instanceof SandboxNotRunningError) return true;
    if (!this._sandboxId) return false;
    try {
      const response = await this._request(`/sandbox/${encodeURIComponent(this._sandboxId)}`);
      return ((await response.json()) as CreateSandboxResponse).state === 'paused';
    } catch {
      return false;
    }
  }

  async getInfo(): Promise<SandboxInfo> {
    // Before this process has started the sandbox, `_sandboxId` is at best a
    // caller-supplied hint for `start()` to reattach by. Asking the proxy
    // about it here would surface a 404 for a hint the proxy does not know
    // (and the workspace tools call `getInfo()` before their first exec),
    // where `start()` would have fallen through to a fresh provision.
    if (!this._sandboxId || this.status !== 'running') {
      return {
        id: this.id,
        name: this.name,
        provider: this.provider,
        status: this.status,
        createdAt: this._createdAt ?? new Date(),
      };
    }
    const response = await this._request(`/sandbox/${encodeURIComponent(this._sandboxId)}`);
    const json = (await response.json()) as CreateSandboxResponse;
    return {
      id: json.id,
      name: this.name,
      provider: this.provider,
      status: this.status,
      createdAt: json.createdAt ? new Date(json.createdAt) : (this._createdAt ?? new Date()),
      metadata: {
        // The platform assigns its own sandbox id on create (the advisory id
        // sent in the POST body is not honored). Expose it so callers that
        // persist a reattach id (e.g. the Factory sandbox fleet, which reads
        // `metadata.sandboxId`) store the id the proxy actually recognizes
        // instead of the locally generated construction id.
        sandboxId: json.id,
        providerResourceId: json.providerResourceId ?? undefined,
        platformStatus: json.status,
      },
    };
  }

  getInstructions(opts?: { requestContext?: RequestContext }): string {
    const defaultInstructions = `Platform sandbox${this._sandboxId ? ` ${this._sandboxId}` : ''}. Execute commands with the sandbox command APIs.`;
    if (typeof this._instructionsOverride === 'function') {
      return this._instructionsOverride({ defaultInstructions, requestContext: opts?.requestContext });
    }
    if (typeof this._instructionsOverride === 'string') return this._instructionsOverride;
    return defaultInstructions;
  }
}

/**
 * Diagnostic fingerprint of the serialized template a sandbox was provisioned
 * with: the same definition (repositories, pinned heads, setup commands,
 * resources) hashes the same on warm and cold boots. `family` is excluded, as
 * in the server's exact-content identity. Not the server's cache digest, which
 * also normalizes resources.
 */
function templateHash(definition: SerializedSandboxTemplate): string {
  const { family: _family, ...content } = definition;
  return createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0, 16);
}
