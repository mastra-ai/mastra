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
