import type { CommandsApi } from '@internal/workspace';
import { Sandbox } from 'e2b';
import type { EntryInfo } from 'e2b';

const E2B_ENVD_VERSION = '0.4.0';

/** Lease payload returned by `POST /v1/e2b/projects/:projectId/sandbox/:sandboxId/exec-lease`. */
export interface ExecLease {
  /** envd access token for the VM. */
  jwt: string;
  /** The VM's envd URL. */
  wsEndpoint: string;
  /** ISO-8601 UTC. Null when the provider issues a token without an expiry. */
  expiresAt: string | null;
}

export interface E2BExecLease extends ExecLease {
  sandboxId: string;
}

/** Inputs to one command run over an exec lease. */
export interface E2BExecOptions {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  /** Wall-clock cap for the command. */
  timeoutMs?: number;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

/**
 * Result of one command run over an exec lease. `exitCode` is `null` when
 * the call ended without an exit code and did not time out.
 */
export interface E2BExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  /** Error message when the call failed at the transport layer. */
  closeReason?: string;
}

/** Runs one command over an exec lease, in place of the sandbox's process manager. */
export type E2BExecRunner = (lease: E2BExecLease, options: E2BExecOptions) => Promise<E2BExecResult>;

/** The VM's envd API, authenticated by the exec lease. */
const sandboxForLease = (lease: E2BExecLease) =>
  new Sandbox({
    sandboxId: lease.sandboxId,
    envdVersion: E2B_ENVD_VERSION,
    envdAccessToken: lease.jwt,
    sandboxUrl: lease.wsEndpoint,
    validateApiKey: false,
  });

/**
 * The subset of E2B's `sandbox.files` API that {@link PlatformSandboxFilesystem}
 * uses. Tests substitute a fake through `PlatformSandboxOptions.e2bFilesFactory`.
 */
export interface E2BFiles {
  read(path: string, opts: { format: 'bytes' }): Promise<Uint8Array>;
  write(path: string, data: string | ArrayBuffer): Promise<unknown>;
  list(path: string, opts?: { depth?: number }): Promise<EntryInfo[]>;
  makeDir(path: string): Promise<boolean>;
  rename(oldPath: string, newPath: string): Promise<unknown>;
  remove(path: string): Promise<void>;
  getInfo(path: string): Promise<EntryInfo>;
}

export type E2BFilesFactory = (lease: E2BExecLease) => E2BFiles;

export type E2BCommandsFactory = (lease: E2BExecLease) => CommandsApi;

/** Opens E2B's files API directly against the VM, authenticated by the exec lease. */
export const e2bFilesForLease: E2BFilesFactory = lease => sandboxForLease(lease).files;

/** Opens E2B's commands API directly against the VM, authenticated by the exec lease. */
export const commandsForLease: E2BCommandsFactory = lease => sandboxForLease(lease).commands;
