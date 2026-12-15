/**
 * Sandbox Errors
 *
 * Error classes for sandbox operations including execution and mounting.
 */

import type { SandboxOperation } from './types';

// =============================================================================
// Base Error
// =============================================================================

export class SandboxError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'SandboxError';
  }
}

/**
 * `code` of a {@link SandboxError} thrown by a process wait when the sandbox went to sleep
 * with the process still running. The process is paused with the sandbox, not dead. The
 * error may carry `woken`, a promise that settles once something wakes the sandbox and
 * the process can be waited on again.
 */
export const SANDBOX_ASLEEP = 'SANDBOX_ASLEEP';

/** Whether a process wait failed because the sandbox went to sleep. See {@link SANDBOX_ASLEEP}. */
export function isSandboxAsleepError(error: unknown): error is SandboxError & { woken?: Promise<void> } {
  return error instanceof SandboxError && error.code === SANDBOX_ASLEEP;
}

// =============================================================================
// Command failure reasons
// =============================================================================

/**
 * Why a command didn't finish with an exit code of its own. Recorded on the command's
 * `data-sandbox-exit` part and shown to the agent, so failures can be counted by cause.
 *
 * - `timed_out`: it ran past its own `timeout` and was stopped.
 * - `aborted`: the run was cancelled while it ran.
 * - `sandbox_asleep`: the sandbox went to sleep under it.
 * - `sandbox_unresponsive`: the sandbox stopped answering, usually because it ran out of memory or CPU.
 * - `sandbox_gone`: the sandbox was shut down or no longer exists.
 * - `connection_lost`: the connection to the sandbox dropped and couldn't be restored; it may still be running.
 * - `sandbox_start_failed`: the sandbox couldn't start, so the command never ran (for example, its setup failed).
 * - `unknown`: anything else. The exit record keeps the raw error.
 */
export type CommandFailureReason =
  | 'timed_out'
  | 'aborted'
  | 'sandbox_asleep'
  | 'sandbox_unresponsive'
  | 'sandbox_gone'
  | 'connection_lost'
  | 'sandbox_start_failed'
  | 'unknown';

/**
 * Sandbox error codes that say why a command failed. A provider throws an error with one of
 * these as its `code` (a {@link SandboxError} or its own error class) to have the failure
 * reported with that reason.
 */
const FAILURE_REASON_BY_CODE = new Map<string, CommandFailureReason>([
  ['TIMEOUT', 'timed_out'],
  ['ABORTED', 'aborted'],
  ['SANDBOX_ASLEEP', 'sandbox_asleep'],
  ['SANDBOX_UNRESPONSIVE', 'sandbox_unresponsive'],
  ['SANDBOX_GONE', 'sandbox_gone'],
  ['SANDBOX_CONNECTION_LOST', 'connection_lost'],
  ['START_FAILED', 'sandbox_start_failed'],
]);

/** The reason a command failed with `error`, read from the error's `code`. */
export function commandFailureReason(error: unknown): CommandFailureReason {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return (typeof code === 'string' && FAILURE_REASON_BY_CODE.get(code)) || 'unknown';
}

// =============================================================================
// Execution Errors
// =============================================================================

export class SandboxExecutionError extends SandboxError {
  constructor(
    message: string,
    public readonly exitCode: number,
    public readonly stdout: string,
    public readonly stderr: string,
  ) {
    super(message, 'EXECUTION_FAILED', { exitCode, stdout, stderr });
    this.name = 'SandboxExecutionError';
  }
}

export class SandboxTimeoutError extends SandboxError {
  constructor(
    public readonly timeoutMs: number,
    public readonly operation: SandboxOperation,
  ) {
    super(`Execution timed out after ${timeoutMs}ms`, 'TIMEOUT', { timeoutMs, operation });
    this.name = 'SandboxTimeoutError';
  }
}

export class SandboxNotReadyError extends SandboxError {
  constructor(idOrStatus: string) {
    super(`Sandbox is not ready: ${idOrStatus}`, 'NOT_READY', { id: idOrStatus });
    this.name = 'SandboxNotReadyError';
  }
}

/**
 * Thrown when a caller requests a sandbox feature that the active provider
 * cannot honor (e.g. an explicit per-file permission mode on a provider whose
 * upload mechanism does not support one).
 */
export class SandboxUnsupportedFeatureError extends SandboxError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'UNSUPPORTED_FEATURE', details);
    this.name = 'SandboxUnsupportedFeatureError';
  }
}

/**
 * Thrown when a sandbox operation is cancelled via an {@link AbortSignal}.
 * Carries a stable `code` of `ABORTED` so callers can reliably detect cancellation.
 */
export class SandboxAbortError extends SandboxError {
  constructor(operation: string = 'operation', reason?: unknown) {
    super(`Sandbox operation aborted: ${operation}`, 'ABORTED', { operation, reason });
    this.name = 'SandboxAbortError';
    this.cause = reason;
  }
}

export class IsolationUnavailableError extends SandboxError {
  constructor(
    public readonly backend: string,
    public readonly reason: string,
  ) {
    super(`Isolation backend '${backend}' is not available: ${reason}`, 'ISOLATION_UNAVAILABLE', { backend, reason });
    this.name = 'IsolationUnavailableError';
  }
}

// =============================================================================
// Mount Errors
// =============================================================================

/**
 * Base error for mount operations.
 */
export class MountError extends SandboxError {
  constructor(
    message: string,
    public readonly mountPath: string,
    details?: Record<string, unknown>,
  ) {
    super(message, 'MOUNT_ERROR', { ...details, mountPath });
    this.name = 'MountError';
  }
}

/**
 * Error thrown when sandbox doesn't support mounting.
 */
export class MountNotSupportedError extends SandboxError {
  constructor(sandboxProvider: string) {
    super(`Sandbox provider '${sandboxProvider}' does not support mounting`, 'MOUNT_NOT_SUPPORTED', {
      sandboxProvider,
    });
    this.name = 'MountNotSupportedError';
  }
}

/**
 * Error thrown when a filesystem cannot be mounted.
 */
export class FilesystemNotMountableError extends SandboxError {
  constructor(filesystemProvider: string, reason?: string) {
    const message = reason
      ? `Filesystem '${filesystemProvider}' cannot be mounted: ${reason}`
      : `Filesystem '${filesystemProvider}' does not support mounting`;
    super(message, 'FILESYSTEM_NOT_MOUNTABLE', { filesystemProvider, reason });
    this.name = 'FilesystemNotMountableError';
  }
}
