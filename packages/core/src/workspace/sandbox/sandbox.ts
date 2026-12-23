/**
 * Workspace Sandbox Interface
 *
 * Defines the contract for sandbox providers that can be used with Workspace.
 * Users pass sandbox provider instances to the Workspace constructor.
 *
 * Sandboxes provide isolated environments for code and command execution.
 * They may have their own filesystem that's separate from the workspace FS.
 *
 * `LocalSandbox` ships with `@mastra/core` for local development. Other providers
 * have their own packages, for example:
 * - `@mastra/e2b`: `E2BSandbox`
 * - `@mastra/modal`: `ModalSandbox`
 * - `@mastra/daytona`: `DaytonaSandbox`
 * - `@mastra/docker`: `DockerSandbox`
 *
 * @example
 * ```typescript
 * import { Workspace } from '@mastra/core/workspace';
 * import { E2BSandbox } from '@mastra/e2b';
 *
 * const workspace = new Workspace({
 *   sandbox: new E2BSandbox(),
 * });
 * ```
 */

import type { RequestContext } from '../../request-context';
import type { WorkspaceFilesystem } from '../filesystem/filesystem';
import type { MountResult } from '../filesystem/mount';
import type { SandboxLifecycle } from '../lifecycle';

export type { SandboxStartOutcome, SandboxStartResult } from '../lifecycle';

import { SandboxError, SandboxUnsupportedFeatureError } from './errors';
import type { SandboxStartHook } from './mastra-sandbox';
import type { MountManager } from './mount-manager';
import type { SandboxProcessManager } from './process-manager';
import type { CommandResult, ExecuteCommandOptions, SandboxInfo } from './types';

// =============================================================================
// Networking Capability
// =============================================================================

/**
 * Optional networking capability for sandboxes that can expose ports publicly.
 *
 * Providers that support public port exposure (Vercel Sandbox, E2B, Daytona,
 * Modal, Blaxel, etc.) implement this to surface public URLs through the
 * abstraction. Enables preview URLs and sandbox deploys.
 *
 * Some providers keep ports private by default, so the URL may ask for
 * sign-in before it serves anything, depending on the provider.
 */
export interface SandboxNetworking {
  /**
   * Get the public URL for an exposed port.
   *
   * @param port - The port number inside the sandbox
   * @returns The URL for the port, or null if the port is not exposed
   *   or the sandbox is not running
   */
  getPortUrl(port: number): Promise<string | null>;
}

/** A file to write into the sandbox filesystem via {@link WorkspaceSandbox.writeFiles}. */
export interface SandboxFileInput {
  /** Destination path inside the sandbox */
  path: string;
  /** File contents */
  content: string | Buffer;
  /**
   * Optional POSIX permission mode for the written file (e.g. `0o600`).
   *
   * Must be an integer in the range `0o001`–`0o777` (permission bits only; no
   * setuid/setgid/sticky bits). A mode of `0` (no permissions) is rejected: it
   * is not usefully provisionable and cannot be represented by every provider's
   * upload transport. When omitted, the provider's default applies (Docker uses
   * `0644`). Providers that cannot honor an explicit mode reject it rather than
   * silently discarding it.
   */
  mode?: number;
}

/** Minimum permitted {@link SandboxFileInput.mode} value. */
export const MIN_SANDBOX_FILE_MODE = 0o001;
/** Maximum permitted {@link SandboxFileInput.mode} value (permission bits only). */
export const MAX_SANDBOX_FILE_MODE = 0o777;

/**
 * Validate an explicit {@link SandboxFileInput.mode} value.
 *
 * @throws {SandboxError} with code `INVALID_ARGUMENT` if the mode is not an
 *   integer in the range `0o001`–`0o777`.
 */
export function validateSandboxFileMode(mode: number): void {
  if (!Number.isInteger(mode) || mode < MIN_SANDBOX_FILE_MODE || mode > MAX_SANDBOX_FILE_MODE) {
    throw new SandboxError(
      `Invalid file mode ${mode}: must be an integer between 0o001 (1) and 0o777 (${MAX_SANDBOX_FILE_MODE}).`,
      'INVALID_ARGUMENT',
      { mode },
    );
  }
}

/**
 * Assert that no file in the list requests an explicit permission mode.
 *
 * Used by providers whose upload mechanism cannot honor a mode, so that an
 * explicit mode is rejected rather than silently discarded.
 *
 * @throws {SandboxUnsupportedFeatureError} if any file specifies a `mode`.
 */
export function assertModesUnsupported(files: SandboxFileInput[], provider: string): void {
  if (files.some(f => f.mode !== undefined)) {
    throw new SandboxUnsupportedFeatureError(
      `The ${provider} sandbox does not support per-file permission modes in writeFiles(). Omit 'mode' to use the provider default.`,
      { provider },
    );
  }
}

/** Options for {@link WorkspaceSandbox.writeFiles}. */
export interface WriteFilesOptions {
  /**
   * Abort signal to cancel the write.
   *
   * Observing the signal is provider-dependent. `DockerSandbox` terminates the
   * in-flight upload when the signal aborts; providers that do not observe the
   * signal run to completion. Providers that observe the signal reject an
   * already-aborted write before archive creation or upload begins.
   *
   * Cancellation rejects with a {@link SandboxAbortError} (code `ABORTED`).
   * Because upload and cancellation race, an upload that completes before the
   * abort is observed resolves normally. Cancellation does not roll back writes:
   * files transferred or extracted before the abort may remain in the sandbox,
   * so callers are responsible for any cleanup or sandbox disposal.
   */
  abortSignal?: AbortSignal;
}

/**
 * Type guard: does this sandbox support the networking capability?
 *
 * @example
 * ```typescript
 * if (supportsNetworking(sandbox)) {
 *   const url = await sandbox.networking.getPortUrl(4111);
 * }
 * ```
 */
export function supportsNetworking(
  sandbox: WorkspaceSandbox,
): sandbox is WorkspaceSandbox & { networking: SandboxNetworking } {
  return typeof sandbox.networking?.getPortUrl === 'function';
}

// =============================================================================
// Computer (Desktop) Capability
// =============================================================================

/** A screenshot of the sandbox's desktop display. */
export interface ComputerScreenshot {
  /** Raw image bytes */
  data: Uint8Array;
  /** Image media type (providers normalize to PNG) */
  mediaType: 'image/png';
}

/** Screen dimensions in pixels. */
export interface ComputerScreenSize {
  width: number;
  height: number;
}

/** A position on the sandbox's desktop display, in pixels from the top-left corner. */
export interface ComputerPosition {
  x: number;
  y: number;
}

/** Screen-space rectangle in the same pixel coordinates as the computer tools. */
export interface AccessibilityBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One accessible object in an {@link AccessibilitySnapshot}. */
export interface AccessibilityNode {
  /** Snapshot-scoped reference to pass to `act` / `setText`. */
  ref: string;
  role: string;
  name: string;
  states: string[];
  actions: string[];
  value?: string;
  bounds?: AccessibilityBounds;
  /** Depth below the root (0 = application). */
  depth: number;
}

/** A read of the desktop's accessibility tree. Refs are valid only for this snapshot. */
export interface AccessibilitySnapshot {
  snapshotId: string;
  nodes: AccessibilityNode[];
  /** True when `maxDepth` or `maxNodes` cut the tree short. */
  truncated: boolean;
}

/** Options for {@link ComputerAccessibility.getTree}. */
export interface AccessibilityTreeOptions {
  /** Only include the application with this name. */
  app?: string;
  maxDepth?: number;
  maxNodes?: number;
}

/**
 * Optional semantic (accessibility-bus) control of a {@link SandboxComputer}.
 *
 * A ref names one accessible object as seen in one snapshot. Implementations
 * must throw {@link AccessibilityRefError} rather than act whenever they
 * cannot show the ref still names the same object: a ref never acts on a
 * different control.
 */
export interface ComputerAccessibility {
  /** Read the accessibility tree. */
  getTree(options?: AccessibilityTreeOptions): Promise<AccessibilitySnapshot>;
  /** Invoke a named action (e.g. `click`) on the object a ref names. */
  act(ref: string, action: string): Promise<void>;
  /** Replace the text of the editable object a ref names. */
  setText(ref: string, text: string): Promise<void>;
}

/** Why an accessibility ref was refused. `gone` means it could not be resolved safely. */
export type AccessibilityRefErrorReason = 'malformed' | 'generation' | 'snapshot-missing' | 'gone' | 'changed';

const ACCESSIBILITY_REF_ERROR_REASONS: readonly AccessibilityRefErrorReason[] = [
  'malformed',
  'generation',
  'snapshot-missing',
  'gone',
  'changed',
];

/** Thrown when an accessibility ref no longer provably names the object it was read from. */
export class AccessibilityRefError extends Error {
  override readonly name = 'AccessibilityRefError';
  readonly ref: string;
  readonly reason: AccessibilityRefErrorReason;

  constructor(ref: string, reason: AccessibilityRefErrorReason, message?: string) {
    super(message ?? accessibilityRefErrorMessage(ref, reason));
    this.ref = ref;
    this.reason = reason;
  }
}

/** Default {@link AccessibilityRefError} message. */
export function accessibilityRefErrorMessage(ref: string, reason: AccessibilityRefErrorReason): string {
  return `Accessibility ref ${ref} is no longer valid (${reason}); read the tree again`;
}

/**
 * Recognise an {@link AccessibilityRefError}, including one thrown by another
 * copy of `@mastra/core` (matched by `name`, a string `ref` and a valid `reason`).
 */
export function isAccessibilityRefError(
  error: unknown,
): error is Pick<AccessibilityRefError, 'name' | 'ref' | 'reason'> & Error {
  if (error instanceof AccessibilityRefError) return true;
  if (!(error instanceof Error) || error.name !== 'AccessibilityRefError') return false;
  const { ref, reason } = error as Partial<AccessibilityRefError>;
  return typeof ref === 'string' && ACCESSIBILITY_REF_ERROR_REASONS.includes(reason as AccessibilityRefErrorReason);
}

/**
 * Optional computer-use (desktop) capability for sandboxes that run a GUI
 * desktop environment.
 *
 * Providers with a controllable display (Daytona Computer Use, E2B Desktop,
 * etc.) implement this to surface screenshot, mouse, and keyboard control
 * through the abstraction. When present on a statically configured workspace
 * sandbox, the workspace tools factory emits the
 * `mastra_workspace_computer_*` tools automatically. Resolver-backed sandboxes
 * do not register these tools because their capabilities are unavailable when
 * the tool list is constructed.
 *
 * Coordinates are in pixels from the top-left corner of the display.
 * Providers normalize their SDK semantics (key names, scroll units) onto
 * this surface and may expose richer native APIs via their own accessors.
 */
export interface SandboxComputer {
  /** Capture the current display as a PNG image. */
  screenshot(): Promise<ComputerScreenshot>;

  /** Left-click at the given coordinates. */
  leftClick(x: number, y: number): Promise<void>;

  /** Right-click at the given coordinates. */
  rightClick(x: number, y: number): Promise<void>;

  /** Double-click (left button) at the given coordinates. */
  doubleClick(x: number, y: number): Promise<void>;

  /** Move the mouse cursor to the given coordinates without clicking. */
  moveMouse(x: number, y: number): Promise<void>;

  /** Press the left button at `from`, drag to `to`, and release. */
  drag(from: ComputerPosition, to: ComputerPosition): Promise<void>;

  /**
   * Scroll the display.
   *
   * @param direction - Scroll direction
   * @param amount - Scroll amount in provider-normalized ticks (positive integer)
   */
  scroll(direction: 'up' | 'down', amount: number): Promise<void>;

  /** Type text into the focused element using the keyboard. */
  type(text: string): Promise<void>;

  /**
   * Press a key or key combination.
   *
   * A single string presses one key (e.g. `'Enter'`, `'Tab'`, `'a'`).
   * An array presses a chord/hotkey (e.g. `['ctrl', 's']`).
   */
  press(key: string | string[]): Promise<void>;

  /** Get the display dimensions. */
  getScreenSize(): Promise<ComputerScreenSize>;

  /** Get the current mouse cursor position. */
  getCursorPosition(): Promise<ComputerPosition>;

  /**
   * Get a URL for a live view of the desktop (e.g. noVNC), or null when
   * unavailable. Optional — not all providers expose a viewer.
   */
  streamUrl?(): Promise<string | null>;

  /**
   * Semantic control through the desktop's accessibility tree. Optional —
   * when present, the workspace also emits the
   * `mastra_workspace_computer_accessibility_*` tools.
   */
  accessibility?: ComputerAccessibility;
}

/**
 * Type guard: does this sandbox support the computer-use (desktop) capability?
 *
 * @example
 * ```typescript
 * if (supportsComputer(sandbox)) {
 *   const { data } = await sandbox.computer.screenshot();
 * }
 * ```
 */
export function supportsComputer(
  sandbox: WorkspaceSandbox,
): sandbox is WorkspaceSandbox & { computer: SandboxComputer } {
  const computer = sandbox.computer;
  return (
    typeof computer?.screenshot === 'function' &&
    typeof computer.leftClick === 'function' &&
    typeof computer.rightClick === 'function' &&
    typeof computer.doubleClick === 'function' &&
    typeof computer.moveMouse === 'function' &&
    typeof computer.drag === 'function' &&
    typeof computer.scroll === 'function' &&
    typeof computer.type === 'function' &&
    typeof computer.press === 'function' &&
    typeof computer.getScreenSize === 'function' &&
    typeof computer.getCursorPosition === 'function'
  );
}

/**
 * Type guard: does this sandbox support the computer capability **and** its
 * optional accessibility part?
 */
export function supportsComputerAccessibility(
  sandbox: WorkspaceSandbox,
): sandbox is WorkspaceSandbox & { computer: SandboxComputer & { accessibility: ComputerAccessibility } } {
  if (!supportsComputer(sandbox)) return false;
  const accessibility = sandbox.computer.accessibility;
  return (
    typeof accessibility?.getTree === 'function' &&
    typeof accessibility.act === 'function' &&
    typeof accessibility.setText === 'function'
  );
}

// =============================================================================
// Sandbox Derivation
// =============================================================================

/**
 * Options for cloning a configured sandbox's configuration into an independent
 * sibling sandbox. See {@link WorkspaceSandbox.clone}.
 */
export interface SandboxCloneOptions {
  /** Unique identifier for the sandbox clone instance. */
  id?: string;
  /**
   * Reattach to an existing provider sandbox (by the provider's own id)
   * instead of provisioning a new one.
   */
  sandboxId?: string;
  /** Environment variables baked into the sandbox clone. */
  env?: Record<string, string>;
  /** Provider working directory for the sandbox clone. */
  workingDirectory?: string;
  /** Idle teardown window (minutes) for the sandbox clone. */
  idleTimeoutMinutes?: number;
  /**
   * Named checkpoint (the persisted artifact written by `snapshot()`) used to
   * seed the sandbox clone on boot and preserve its state across restarts.
   * Providers without checkpoint support may ignore this option.
   */
  checkpointName?: string;
  /**
   * Fallback checkpoint used to seed the sandbox when `checkpointName` has no
   * stored state yet (e.g. a repo-level warm base checkpoint for a brand-new
   * session). Boot-only: `snapshot()` keeps writing to `checkpointName` and
   * never overwrites the seed.
   * Providers without checkpoint support may ignore this option.
   */
  seedCheckpointName?: string;
  /** Opaque user subject attributed to provider requests for this clone. */
  actingUserId?: string;
}

// =============================================================================
// Sandbox Interface
// =============================================================================

/**
 * Abstract sandbox interface for code and command execution.
 *
 * Providers implement this interface to provide execution capabilities.
 * Users instantiate providers and pass them to the Workspace constructor.
 *
 * Sandboxes provide isolated environments for running untrusted code.
 * They may have their own filesystem that's separate from the workspace FS.
 *
 * Lifecycle methods (from SandboxLifecycle interface) are all optional:
 * - start(): Begin operation (spin up instance)
 * - stop(): Pause operation (pause instance)
 * - destroy(): Clean up resources (terminate instance)
 * - isReady(): Check if ready for operations
 * - getInfo(): Get status and metadata
 */
export interface WorkspaceSandbox extends SandboxLifecycle<SandboxInfo> {
  /** Unique identifier for this sandbox instance */
  readonly id: string;

  /** Human-readable name (e.g., 'E2B Sandbox', 'Docker') */
  readonly name: string;

  /** Provider type identifier */
  readonly provider: string;

  /** Native pipefail support guaranteed by the shell used for string commands; unset if unknown. */
  readonly nativePipefail?: boolean;

  /**
   * The provider's physical, reattachable sandbox id, resolved after the VM is
   * started (connected or created). Distinct from `id`, which is the logical
   * identity: persist this to reattach deterministically to the same VM on a
   * later resume. Undefined until the sandbox has been started, or for
   * providers with no separate physical id (e.g. local process sandboxes).
   */
  readonly sandboxId?: string;

  /**
   * Capture the sandbox's current state as a checkpoint when the provider
   * supports it. Terminology: *snapshot* is the act of capturing; the named,
   * persisted artifact it writes is a *checkpoint*
   * (see `SandboxCloneOptions.checkpointName`).
   * Providers without checkpoint support resolve without performing work.
   */
  snapshot(): Promise<void>;

  /**
   * Whether `snapshot()` persists real checkpoints that can later seed a
   * sandbox (via `SandboxCloneOptions.checkpointName`). Providers whose
   * `snapshot()` is a no-op leave this unset/false so checkpoint-dependent
   * features (base checkpoints, boot-from-checkpoint, revival from
   * checkpoint) know to skip them.
   */
  readonly supportsCheckpoints?: boolean;

  /**
   * Reboot the sandbox's environment, keeping its files.
   *
   * For recovering from an environment too busy to answer: running processes
   * and memory are dropped, files on disk are kept. Works even when commands
   * time out. Rejects with a 404 or 410 error when the environment is gone.
   * Optional; providers that can't reboot leave it unset.
   */
  restart?(): Promise<void>;

  /**
   * Get instructions describing how this sandbox works.
   * Used in tool descriptions to help agents understand execution context.
   *
   * @param opts - Optional options including request context for per-request customisation
   * @returns A string describing how to use this sandbox
   */
  getInstructions?(opts?: { requestContext?: RequestContext }): string;

  // ---------------------------------------------------------------------------
  // Cloning (Optional)
  // ---------------------------------------------------------------------------

  /**
   * Construct an independent sibling sandbox that inherits this sandbox's
   * configuration (credentials, provider settings, defaults) with
   * per-instance overrides.
   *
   * Performs no I/O — the sandbox clone provisions (or reattaches, when
   * `sandboxId` is set) on its own `start()`. Implement this when one
   * configured sandbox should act as the template for a fleet of independent
   * sandboxes (e.g. one per project).
   *
   * Optional — consumers that need fleets (like the MastraCode web factory)
   * only support sandboxes that implement it.
   */
  clone?(options?: SandboxCloneOptions): WorkspaceSandbox;

  // ---------------------------------------------------------------------------
  // Command Execution
  // ---------------------------------------------------------------------------

  /**
   * Execute a shell command and wait for it to complete.
   * Optional - if not implemented, the workspace_execute_command tool won't be available.
   *
   * @example
   * ```typescript
   * await sandbox.executeCommand('npm install');
   *
   * // With options
   * await sandbox.executeCommand('npm install', [], { timeout: 60000 });
   *
   * // With args array (each arg is shell-quoted automatically)
   * await sandbox.executeCommand('npm', ['install'], { timeout: 60000 });
   * ```
   *
   * @throws {SandboxExecutionError} if command fails to start
   * @throws {SandboxTimeoutError} if command times out
   */
  executeCommand?(command: string, args?: string[], options?: ExecuteCommandOptions): Promise<CommandResult>;

  /**
   * Update the sandbox's runtime environment overlay.
   *
   * The updater receives a copy of the current overlay and returns the new
   * one. Values are made visible to subsequent commands and processes routed
   * through the sandbox's process manager; this is not VM-level environment.
   * Optional - available on sandboxes that support runtime env updates.
   *
   * @example
   * ```typescript
   * sandbox.setEnv(env => ({ ...env, GH_TOKEN: token }));
   * ```
   */
  setEnv?(update: (env: Record<string, string | undefined>) => Record<string, string | undefined>): void;

  /**
   * Attach or replace the sandbox's start hook after construction.
   *
   * The updater receives the currently installed hook and returns the one to
   * install, so callers compose rather than clobber. The hook runs inside every
   * start, and a thrown error fails that start. Only starts beginning after the
   * call see the new hook.
   * Optional - available on sandboxes that support runtime hook updates.
   *
   * @example
   * ```typescript
   * sandbox.setOnStart(prev => async args => {
   *   await runSetup(args);
   *   await prev?.(args);
   * });
   * ```
   */
  setOnStart?(update: (previous: SandboxStartHook | undefined) => SandboxStartHook): void;

  // ---------------------------------------------------------------------------
  // Networking (Optional)
  // ---------------------------------------------------------------------------

  /**
   * Networking capability for sandboxes that can expose ports publicly.
   * Optional - only available on providers that support public port exposure.
   * Enables preview URLs and sandbox deploys.
   *
   * @example
   * ```typescript
   * const url = await sandbox.networking?.getPortUrl(4111);
   * ```
   */
  readonly networking?: SandboxNetworking;

  // ---------------------------------------------------------------------------
  // Computer Use (Optional)
  // ---------------------------------------------------------------------------

  /**
   * Computer-use (desktop) capability for sandboxes with a GUI desktop.
   * Optional - only available on providers with a controllable display.
   * When present, workspace computer tools (screenshot/click/type/…) are
   * emitted automatically.
   *
   * @example
   * ```typescript
   * const { data } = await sandbox.computer?.screenshot();
   * ```
   */
  readonly computer?: SandboxComputer;

  // ---------------------------------------------------------------------------
  // File Upload (Optional)
  // ---------------------------------------------------------------------------

  /**
   * Bulk-write files into the sandbox's own filesystem.
   * Optional fast path - providers with a native file-upload API implement this.
   * Callers should fall back to `executeCommand` when unavailable.
   *
   * @example
   * ```typescript
   * await sandbox.writeFiles?.([{ path: '/app/index.mjs', content: bundle }]);
   * ```
   *
   * Pass `options.abortSignal` to cancel the write. See {@link WriteFilesOptions}
   * for the cancellation contract (provider-dependent observance, the
   * completion-versus-cancellation race, and the partial-write boundary).
   */
  writeFiles?(files: SandboxFileInput[], options?: WriteFilesOptions): Promise<void>;

  // ---------------------------------------------------------------------------
  // Native filesystem (Optional)
  // ---------------------------------------------------------------------------

  /**
   * Direct access to the sandbox's own disk through the provider's file API.
   * Optional fast path - providers with a native file API implement this so
   * file operations don't need a shell command each. Callers should fall back
   * to `executeCommand` when unavailable.
   *
   * Paths are absolute paths inside the sandbox. The provider owns containment:
   * no workspace-root or symlink confinement is implied, so a caller that needs
   * it must check paths itself.
   *
   * @example
   * ```typescript
   * const content = sandbox.filesystem
   *   ? await sandbox.filesystem.readFile('/workspace/app/package.json', { encoding: 'utf-8' })
   *   : (await sandbox.executeCommand?.('cat', ['/workspace/app/package.json']))?.stdout;
   * ```
   */
  readonly filesystem?: WorkspaceFilesystem;

  // ---------------------------------------------------------------------------
  // Process Management (Optional)
  // ---------------------------------------------------------------------------

  /**
   * Process manager.
   * Optional - if not implemented, process management tools won't be available.
   *
   * Provides methods to spawn long-running processes, list them, and interact
   * with them via their {@link ProcessHandle} (kill, sendStdin, wait, read output).
   *
   * @example
   * ```typescript
   * const handle = await sandbox.processes.spawn('node server.js');
   * console.log(handle.pid);
   *
   * const procs = await sandbox.processes.list();
   * const proc = await sandbox.processes.get(handle.pid);
   * // Read without releasing an exited process, so other readers still find it
   * const peek = await sandbox.processes.get(handle.pid, { release: false });
   * await proc?.sendStdin('hello\n');
   * await proc?.kill();
   * ```
   */
  readonly processes?: SandboxProcessManager;

  // ---------------------------------------------------------------------------
  // Mounting Support (Optional)
  // ---------------------------------------------------------------------------

  /**
   * Mount manager for tracking and processing filesystem mounts.
   * Only available if the sandbox implements mount().
   *
   * @example
   * ```typescript
   * // Add pending mounts
   * sandbox.mounts?.add({ '/data': s3fs });
   *
   * // Check mount entries
   * const entries = sandbox.mounts?.entries;
   * ```
   */
  readonly mounts?: MountManager;

  /**
   * Mount a filesystem at a path in the sandbox.
   * Uses FUSE tools (s3fs, gcsfuse) to mount cloud storage.
   *
   * @param filesystem - The filesystem to mount
   * @param mountPath - Path in the sandbox where filesystem should be mounted
   * @returns Mount result with success status and mount path
   * @throws {MountError} if mount fails
   * @throws {MountNotSupportedError} if sandbox doesn't support mounting
   * @throws {FilesystemNotMountableError} if filesystem cannot be mounted
   */
  mount?(filesystem: WorkspaceFilesystem, mountPath: string): Promise<MountResult>;

  /**
   * Unmount a filesystem from a path in the sandbox.
   *
   * @param mountPath - Path to unmount
   */
  unmount?(mountPath: string): Promise<void>;
}
