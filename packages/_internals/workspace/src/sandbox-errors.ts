import { SandboxError } from '@mastra/core/workspace';

/**
 * Sandbox failures a provider throws so core reports a command that hit them
 * with a failure reason. Core reads the error's `code`, so these work with any
 * `@mastra/core` version: an older one just reports the reason as unknown.
 */

/** The sandbox stopped answering, usually because it ran out of memory or CPU. Reported as `sandbox_unresponsive`. */
export class SandboxUnresponsiveError extends SandboxError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'SANDBOX_UNRESPONSIVE', details);
    this.name = 'SandboxUnresponsiveError';
  }
}

/** The sandbox was shut down or no longer exists. Reported as `sandbox_gone`. */
export class SandboxGoneError extends SandboxError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'SANDBOX_GONE', details);
    this.name = 'SandboxGoneError';
  }
}

/** The connection to the sandbox dropped and couldn't be restored; the command may still be running. Reported as `connection_lost`. */
export class SandboxConnectionLostError extends SandboxError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'SANDBOX_CONNECTION_LOST', details);
    this.name = 'SandboxConnectionLostError';
  }
}

/** The sandbox went to sleep under the command. Reported as `sandbox_asleep`. */
export class SandboxAsleepError extends SandboxError {
  constructor(message: string, details?: Record<string, unknown>) {
    super(message, 'SANDBOX_ASLEEP', details);
    this.name = 'SandboxAsleepError';
  }
}
