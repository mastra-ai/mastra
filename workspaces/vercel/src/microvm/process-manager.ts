/**
 * Vercel Sandbox (MicroVM) Process Manager
 *
 * Implements SandboxProcessManager for the `@vercel/sandbox` SDK. Each spawn()
 * starts a detached command via `sandbox.runCommand({ detached: true })` and
 * streams its output through the command's async `logs()` iterator.
 *
 * The Vercel Sandbox SDK does not expose a stdin channel for running commands,
 * so `sendStdin()` throws a clear "not supported" error.
 */

import { ProcessHandle, UnsupportedStdinCloseError, SandboxProcessManager } from '@mastra/core/workspace';
import type { CommandResult, ProcessInfo, SpawnProcessOptions } from '@mastra/core/workspace';
import type { Command } from '@vercel/sandbox';
import type { VercelSandbox } from './index';

// =============================================================================
// Process Handle
// =============================================================================

const KILL_DRAIN_GRACE_MS = 1_000;

/** Limit on the kill helper, so an unresponsive sandbox can't block `kill()`. */
const KILL_HELPER_TIMEOUT_MS = 10_000;

/**
 * Runs a command ($2) in its own process group and records the group id in a file ($1), because
 * `Command.kill()` signals only a single process. The group comes from `setsid`, or from bash's job control
 * on images without it. With neither, the command runs directly.
 *
 * On SIGTERM, which `Command.kill()` sends, the wrapper kills the group itself, so a kill still works when
 * KILL_SCRIPT can't run. That needs the command in the background, where shells ignore SIGINT and SIGQUIT,
 * so `env` restores those where it can. Job control doesn't ignore them.
 */
const SPAWN_SCRIPT = `
trap 'kill -KILL -"$!" 2>/dev/null || kill -KILL "$!" 2>/dev/null; rm -f "$1"; exit 137' TERM
if setsid true >/dev/null 2>&1; then
  reset='env --default-signal=INT,QUIT'
  $reset true >/dev/null 2>&1 || reset=
  setsid $reset sh -c "$2" &
elif [ -n "$BASH_VERSION" ]; then
  set -m
  sh -c "$2" &
  set +m
else
  exec sh -c "$2"
fi
echo "$!" > "$1"
exec 2>/dev/null # The shell would report a killed command here.
wait "$!"
ret=$?
rm -f "$1"
exit $ret
`;

/** Kills the process group recorded in $1. Waits briefly for the file, in case the command only just started. */
const KILL_SCRIPT = `
i=0
while [ ! -s "$1" ] && [ "$i" -lt 20 ]; do sleep 0.05; i=$((i + 1)); done
pgid=$(cat "$1" 2>/dev/null)
rm -f "$1"
[ -n "$pgid" ] && kill -KILL -"$pgid"
`;

/**
 * Wraps a detached Vercel Sandbox {@link Command} to conform to Mastra's
 * ProcessHandle. Not exported — internal to this module.
 */
class VercelSandboxProcessHandle extends ProcessHandle {
  readonly pid: string;

  private readonly _command: Command;
  private readonly _killGroup: () => Promise<unknown>;
  private readonly _startTime: number;
  private readonly _timeout?: number;

  private _exitCode: number | undefined;
  private _waitPromise: Promise<CommandResult> | null = null;
  private _streamingPromise: Promise<void> | null = null;
  /** Aborts the `cmd.logs()` subscription. */
  readonly logsAbort = new AbortController();
  private _killed = false;

  constructor(command: Command, killGroup: () => Promise<unknown>, startTime: number, options?: SpawnProcessOptions) {
    super(options);
    this.pid = command.cmdId;
    this._command = command;
    this._killGroup = killGroup;
    this._startTime = startTime;
    this._timeout = options?.timeout;
  }

  get exitCode(): number | undefined {
    return this._exitCode;
  }

  /** @internal Set by the process manager after streaming starts. */
  set streamingPromise(p: Promise<void>) {
    this._streamingPromise = p;
  }

  async wait(): Promise<CommandResult> {
    if (!this._waitPromise) {
      this._waitPromise = this._doWait();
    }
    return this._waitPromise;
  }

  private async _doWait(): Promise<CommandResult> {
    const finishedPromise = this._command
      .wait()
      .then(finished => {
        if (this._exitCode === undefined) this._exitCode = finished.exitCode;
      })
      .catch(() => {
        if (this._exitCode === undefined) this._exitCode = 1;
      });

    if (this._timeout) {
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<'timeout'>(resolve => {
        timeoutId = setTimeout(() => resolve('timeout'), this._timeout);
      });

      const outcome = await Promise.race([finishedPromise.then(() => 'done' as const), timeoutPromise]);
      clearTimeout(timeoutId);

      if (outcome === 'timeout') {
        await this.kill();
        this._exitCode = 124;
        await this._drainStream();
        return {
          success: false,
          exitCode: 124,
          stdout: this.stdout,
          stderr: this.stderr || `Command timed out after ${this._timeout}ms`,
          executionTimeMs: Date.now() - this._startTime,
          killed: true,
          timedOut: true,
        };
      }
    } else {
      await finishedPromise;
    }

    // Drain any remaining streamed output before reporting the result.
    await this._drainStream();

    if (this._killed) {
      return {
        success: false,
        exitCode: this._exitCode ?? 137,
        stdout: this.stdout,
        stderr: this.stderr,
        executionTimeMs: Date.now() - this._startTime,
        killed: true,
        timedOut: false,
      };
    }

    return {
      success: this._exitCode === 0,
      exitCode: this._exitCode ?? 1,
      stdout: this.stdout,
      stderr: this.stderr,
      executionTimeMs: Date.now() - this._startTime,
    };
  }

  /**
   * A child that survives a kill (e.g. one that started its own session) can keep the log stream open,
   * so after a kill, stop waiting for the stream after a grace period.
   */
  private async _drainStream(): Promise<void> {
    const streaming = this._streamingPromise?.catch(() => {});
    if (!this._killed) return streaming;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([streaming, new Promise<void>(resolve => (timer = setTimeout(resolve, KILL_DRAIN_GRACE_MS)))]);
    clearTimeout(timer);
    // Stop following output from a surviving child once the grace period ends.
    this.logsAbort.abort();
  }

  async kill(): Promise<boolean> {
    if (this._exitCode !== undefined && !this._killed) return false;
    this._killed = true;
    if (this._exitCode === undefined) this._exitCode = 137; // SIGKILL
    try {
      await this._killGroup();
    } catch {
      // Still kill the command itself below.
    }
    try {
      await this._command.kill();
    } catch {
      // Command may already be gone.
    }
    return true;
  }

  async sendStdin(_data: string): Promise<void> {
    throw new Error('VercelSandbox does not support sending stdin to running processes.');
  }

  async closeStdin(): Promise<void> {
    throw new UnsupportedStdinCloseError('VercelSandbox does not support closing stdin for running processes.');
  }
}

// =============================================================================
// Process Manager
// =============================================================================

/**
 * Vercel Sandbox implementation of SandboxProcessManager. Uses one detached
 * `runCommand` per spawned process.
 */
export class VercelSandboxProcessManager extends SandboxProcessManager<VercelSandbox> {
  async spawn(command: string, options: SpawnProcessOptions = {}): Promise<ProcessHandle> {
    // The base spawn wrapper already merged the sandbox env into options.env
    const mergedEnv = { ...options.env };
    const env = Object.fromEntries(
      Object.entries(mergedEnv).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );

    // The workspace passes a full command string; run it through a shell so
    // pipes, redirects, and builtins behave as expected.
    const cwd = options.cwd ?? this.sandbox.workingDirectory;
    const sandbox = this.sandbox.sandbox;
    const pgidFile = `/tmp/.mastra-pgid-${globalThis.crypto.randomUUID()}`;
    const cmd = await sandbox.runCommand({
      cmd: 'sh',
      args: ['-c', SPAWN_SCRIPT, 'sh', pgidFile, command],
      ...(cwd ? { cwd } : {}),
      ...(Object.keys(env).length ? { env } : {}),
      detached: true,
    });

    const killGroup = () =>
      sandbox.runCommand({
        cmd: 'sh',
        args: ['-c', KILL_SCRIPT, 'sh', pgidFile],
        signal: AbortSignal.timeout(KILL_HELPER_TIMEOUT_MS),
      });
    const handle = new VercelSandboxProcessHandle(cmd, killGroup, Date.now(), options);

    const streamingPromise = (async () => {
      for await (const log of cmd.logs({ signal: handle.logsAbort.signal })) {
        if (log.stream === 'stdout') handle.emitStdout(log.data);
        else handle.emitStderr(log.data);
      }
    })().catch(() => {
      // Stream ends when the command exits or is killed — swallow the error.
    });

    handle.streamingPromise = streamingPromise;

    this._tracked.set(handle.pid, handle);
    return handle;
  }

  async list(): Promise<ProcessInfo[]> {
    const result: ProcessInfo[] = [];
    for (const [pid, handle] of this._tracked) {
      result.push({
        pid,
        command: handle.command,
        running: handle.exitCode === undefined,
        exitCode: handle.exitCode,
      });
    }
    return result;
  }
}
