import { spawn } from 'node:child_process';

export interface SandboxExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutSeconds?: number;
}

export interface SandboxExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a shell command to completion. `PlatformSandboxes.exec` bound to one sandbox fits this shape. */
export type SandboxExec = (command: string, options?: SandboxExecOptions) => Promise<SandboxExecResult>;

/** Every exec is a short shell step; a stalled request must not hang the editor. */
export const STEP_TIMEOUT_SECONDS = 30;

/** Single-quotes a value for `sh`. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Runs commands with the local `sh`, for tests that stand this machine in for a sandbox. */
export function localExec(baseEnv: Record<string, string | undefined> = process.env, shell = 'sh'): SandboxExec {
  return (command, options = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(shell, ['-c', command], {
        cwd: options.cwd,
        env: { ...baseEnv, ...options.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: options.timeoutSeconds ? options.timeoutSeconds * 1000 : undefined,
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout.on('data', chunk => stdout.push(chunk));
      child.stderr.on('data', chunk => stderr.push(chunk));
      child.on('error', reject);
      child.on('close', code =>
        resolve({
          exitCode: code,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
        }),
      );
    });
}
