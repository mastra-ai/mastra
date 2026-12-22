/**
 * Local Process Manager
 *
 * Local implementation of SandboxProcessManager using execa.
 * Tracks processes in-memory since there's no server to query.
 */

import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

import type { ResultPromise, Options as ExecaOptions } from 'execa';

import { getExeca } from './execa';
import type { LocalSandbox } from './local-sandbox';
import { ProcessHandle, SandboxProcessManager } from './process-manager';
import type { ProcessInfo, SpawnProcessOptions } from './process-manager';
import type { ProcessManagerOptions } from './process-manager/process-manager';
import type { CommandResult } from './types';
import { shellQuote } from './utils';

const isWindows = process.platform === 'win32';

/** How long a timed-out process tree gets to exit after SIGTERM before it is sent SIGKILL. */
const TIMEOUT_KILL_GRACE_MS = 2_000;

/** How long output may keep draining after the process exits before wait() settles without it. */
const EXIT_OUTPUT_GRACE_MS = 2_000;

const OOM_SCORE_ADJ_PATH = '/proc/self/oom_score_adj';

/** `oom_score_adj` given to spawned commands unless `MASTRA_COMMAND_OOM_SCORE_ADJ` overrides it. */
const DEFAULT_COMMAND_OOM_SCORE_ADJ = 500;

/**
 * The `oom_score_adj` to give spawned commands: `MASTRA_COMMAND_OOM_SCORE_ADJ` (1-1000), or the
 * default when it is unset or not a number. `0`, `off` or `false` turns the adjustment off.
 */
function commandOomScoreAdj(): number | undefined {
  const configured = process.env.MASTRA_COMMAND_OOM_SCORE_ADJ?.trim();
  if (configured && /^(0+|off|false)$/i.test(configured)) return undefined;
  if (configured && /^\d+$/.test(configured)) return Math.min(Number(configured), 1000);
  return DEFAULT_COMMAND_OOM_SCORE_ADJ;
}

/**
 * Prefix a shell command so that its shell raises its own `oom_score_adj` first (Linux only).
 *
 * The agent and the commands it runs share one memory limit in a container. When a command's
 * processes use it all up, the kernel OOM killer kills the process with the highest score, and a
 * Node agent holding a few hundred MB often outscores each of many smaller workers. Everything the
 * shell starts inherits the raised score (also across `exec`), so the kernel kills the workload
 * instead, and the agent sees `Killed` / exit 137 in the command result.
 *
 * Raising your own score needs no privilege. A failed write (no `/proc`, read-only `/proc`) is
 * silent, and the prefix changes neither the command's output nor its exit status. It stays on
 * the command's first line, so shell error line numbers are unchanged. It is skipped when the
 * agent's own score is already at or above the target, since lowering a score needs privilege.
 */
function withRaisedOomScore(command: string): string {
  if (process.platform !== 'linux') return command;
  const target = commandOomScoreAdj();
  if (target === undefined) return command;
  let current: number;
  try {
    current = Number.parseInt(readFileSync(OOM_SCORE_ADJ_PATH, 'utf8'), 10);
  } catch {
    return command;
  }
  if (!(current < target)) return command;
  return `{ echo ${target} >${OOM_SCORE_ADJ_PATH}; } 2>/dev/null; ${command}`;
}

/**
 * Find a POSIX shell on Windows for commands built with POSIX quoting.
 * Checks `MASTRA_WINDOWS_SHELL`, then Git Bash next to a `git.exe` on the command's PATH
 * (Git for Windows puts `Git\cmd` on PATH, not `Git\bin`), then the default
 * Git for Windows install location. Bare `bash` on PATH is skipped on purpose:
 * it is often WSL's launcher, which can't see Windows paths.
 */
function findWindowsPosixShell(searchPath: string | undefined): string | undefined {
  const candidates: string[] = [];
  const configured = process.env.MASTRA_WINDOWS_SHELL?.trim();
  // A bare `cmd`/`cmd.exe` opt-out resolves through PATH at spawn time, so there's no file to check.
  if (configured && /^cmd(\.exe)?$/i.test(configured)) return configured;
  if (configured) candidates.push(configured);
  for (const dir of (searchPath ?? '').split(path.win32.delimiter)) {
    if (dir && existsSync(path.win32.join(dir, 'git.exe'))) {
      candidates.push(
        path.win32.join(dir, '..', 'bin', 'bash.exe'),
        path.win32.join(dir, '..', '..', 'bin', 'bash.exe'),
      );
    }
  }
  candidates.push(path.win32.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'));
  return candidates.find(candidate => existsSync(candidate));
}

// =============================================================================
// Local Process Handle
// =============================================================================

/**
 * Local implementation of ProcessHandle wrapping an execa subprocess.
 * Not exported — internal to this module.
 */
class LocalProcessHandle extends ProcessHandle {
  readonly pid: string;
  exitCode: number | undefined;

  private readonly _numericPid: number;
  private subprocess: ResultPromise;
  private readonly waitPromise: Promise<CommandResult>;
  private readonly startTime: number;

  constructor(
    subprocess: ResultPromise,
    pid: number,
    startTime: number,
    options?: SpawnProcessOptions,
    outputEncoding = 'utf-8',
  ) {
    super(options);
    this.pid = String(pid);
    this._numericPid = pid;
    this.subprocess = subprocess;
    this.startTime = startTime;

    let timedOut = false;
    let killTimeoutId: ReturnType<typeof setTimeout> | undefined;
    let releaseTimeoutId: ReturnType<typeof setTimeout> | undefined;
    let exitGraceId: ReturnType<typeof setTimeout> | undefined;
    const timeoutId = options?.timeout
      ? setTimeout(() => {
          timedOut = true;
          // Kill the entire process tree so child processes are also terminated.
          // We handle timeout ourselves rather than using execa's timeout option
          // because execa only kills the direct subprocess, not the process tree.
          void killProcessTree(this._numericPid, subprocess, 'SIGTERM');
          // A process can ignore SIGTERM, and the shell can exit while a descendant
          // keeps stdout open. Either way 'close' never fires, so escalate to SIGKILL.
          killTimeoutId = setTimeout(() => {
            void killProcessTree(this._numericPid, subprocess, 'SIGKILL');
            // A descendant that left the process group can still hold the pipes.
            // Stop reading them so wait() settles instead of hanging.
            releaseTimeoutId = setTimeout(() => {
              subprocess.stdout?.destroy();
              subprocess.stderr?.destroy();
            }, TIMEOUT_KILL_GRACE_MS);
          }, TIMEOUT_KILL_GRACE_MS);
        }, options.timeout)
      : undefined;
    const clearTimers = () => {
      clearTimeout(timeoutId);
      clearTimeout(killTimeoutId);
      clearTimeout(releaseTimeoutId);
      clearTimeout(exitGraceId);
    };
    const toExitCode = (code: number | null, signal: NodeJS.Signals | null) =>
      signal && code === null ? 128 : (code ?? 0);

    const stdoutDecoder = new TextDecoder(outputEncoding);
    const stderrDecoder = new TextDecoder(outputEncoding);
    let stdoutDecoderEnded = false;
    let stderrDecoderEnded = false;

    const flushStdoutDecoder = () => {
      if (stdoutDecoderEnded) return;
      stdoutDecoderEnded = true;
      const data = stdoutDecoder.decode();
      if (data) this.emitStdout(data);
    };

    const flushStderrDecoder = () => {
      if (stderrDecoderEnded) return;
      stderrDecoderEnded = true;
      const data = stderrDecoder.decode();
      if (data) this.emitStderr(data);
    };

    this.waitPromise = new Promise<CommandResult>(resolve => {
      let settled = false;
      const settle = (exitCode: number, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        resolve({
          success: exitCode === 0,
          exitCode,
          stdout: this.stdout,
          stderr: this.stderr,
          executionTimeMs: Date.now() - this.startTime,
          killed: signal !== null,
          timedOut,
        });
      };
      subprocess.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
        clearTimers();
        flushStdoutDecoder();
        flushStderrDecoder();
        if (timedOut) {
          const timeoutMsg = `\nProcess timed out after ${options!.timeout}ms`;
          this.emitStderr(timeoutMsg);
          this.exitCode = 124;
        } else {
          this.exitCode = toExitCode(code, signal);
        }
        // 'close' means the process and whatever held its output are gone, so
        // this is the real exit: anything coupled to the handle's lifetime can
        // let go of it, and the run's abort signal is no longer needed.
        this.notifyExited();
        settle(this.exitCode, signal);
      });
      // 'close' waits for stdout and stderr to close too, and a descendant the
      // process left behind (`cmd &`, or one in its own process group such as
      // `timeout`'s) can hold them open long after the process exited. wait()
      // settles on the exit once its output has had time to drain. exitCode
      // stays unset until 'close', so the handle still counts as running while
      // the descendant holds its output: kill() and sandbox stop still reach it,
      // and the process manager keeps listing it. A timed-out process is left
      // to the timeout's own kill escalation and pipe release.
      subprocess.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
        exitGraceId = setTimeout(() => {
          if (!timedOut) settle(toExitCode(code, signal), signal);
        }, EXIT_OUTPUT_GRACE_MS);
      });

      subprocess.on('error', (err: Error) => {
        settled = true;
        clearTimers();
        flushStdoutDecoder();
        flushStderrDecoder();
        this.emitStderr(err.message);
        this.exitCode = 1;
        this.notifyExited();
        resolve({
          success: false,
          exitCode: 1,
          stdout: this.stdout,
          stderr: this.stderr,
          executionTimeMs: Date.now() - this.startTime,
        });
      });
    });

    subprocess.stdout?.on('data', (data: Buffer) => {
      const decoded = stdoutDecoder.decode(data, { stream: true });
      if (decoded) this.emitStdout(decoded);
    });
    subprocess.stdout?.on('end', flushStdoutDecoder);

    subprocess.stderr?.on('data', (data: Buffer) => {
      const decoded = stderrDecoder.decode(data, { stream: true });
      if (decoded) this.emitStderr(decoded);
    });
    subprocess.stderr?.on('end', flushStderrDecoder);
  }

  async wait(): Promise<CommandResult> {
    return this.waitPromise;
  }

  async kill(): Promise<boolean> {
    if (this.exitCode !== undefined) return false;
    // Kill the entire process tree to ensure child processes spawned by the
    // shell are also terminated. Without this, commands like
    // "echo foo; sleep 60" would leave orphaned children holding stdio open.
    await killProcessTree(this._numericPid, this.subprocess, 'SIGKILL');
    return true;
  }

  async sendStdin(data: string): Promise<void> {
    if (this.exitCode !== undefined) {
      throw new Error(`Process ${this.pid} has already exited with code ${this.exitCode}`);
    }
    if (!this.subprocess.stdin) {
      throw new Error(`Process ${this.pid} does not have stdin available`);
    }
    return new Promise<void>((resolve, reject) => {
      this.subprocess.stdin!.write(data, (err: Error | null | undefined) => (err ? reject(err) : resolve()));
    });
  }

  async closeStdin(): Promise<void> {
    if (this.exitCode !== undefined) {
      throw new Error(`Process ${this.pid} has already exited with code ${this.exitCode}`);
    }
    if (!this.subprocess.stdin) {
      throw new Error(`Process ${this.pid} does not have stdin available`);
    }
    if (this.subprocess.stdin.writableEnded) return;
    return new Promise<void>((resolve, reject) => {
      this.subprocess.stdin!.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  }
}

// =============================================================================
// Process Tree Killing
// =============================================================================

/**
 * Kill a process and all its children.
 *
 * On Unix, we use process groups (negative PID) since processes are spawned
 * with `detached: true` which creates a new process group.
 *
 * On Windows, `process.kill(-pid)` doesn't work (no process groups), and
 * `detached: true` opens a new console window. Instead we use `taskkill /T`
 * which recursively kills the process tree by PID.
 */
async function killProcessTree(pid: number, subprocess: ResultPromise, signal: NodeJS.Signals): Promise<void> {
  if (isWindows) {
    try {
      // /T = kill child processes, /F = force, /PID = target process
      const execa = await getExeca();
      await execa('taskkill', ['/T', '/F', '/PID', String(pid)], { reject: false, stdio: 'ignore' });
    } catch {
      // taskkill binary not found — fall back to direct kill
      subprocess.kill(signal);
    }
  } else {
    try {
      process.kill(-pid, signal);
    } catch {
      subprocess.kill(signal);
    }
  }
}

// =============================================================================
// Local Process Manager
// =============================================================================

/**
 * Local implementation of SandboxProcessManager.
 * Spawns processes via execa and tracks them in-memory.
 */
export interface LocalProcessManagerOptions extends ProcessManagerOptions {
  /** Encoding used to decode child stdout/stderr (any WHATWG encoding label). Default: 'utf-8'. */
  outputEncoding?: string;
}

export class LocalProcessManager extends SandboxProcessManager<LocalSandbox> {
  private readonly outputEncoding: string;

  constructor({ outputEncoding = 'utf-8', ...options }: LocalProcessManagerOptions = {}) {
    super(options);
    // Fail fast on unsupported labels (e.g. Node builds without full ICU).
    new TextDecoder(outputEncoding);
    this.outputEncoding = outputEncoding;
  }

  async spawn(command: string, options: SpawnProcessOptions = {}): Promise<ProcessHandle> {
    let cwd = this.sandbox.workingDirectory;
    if (options.cwd) {
      if (path.isAbsolute(options.cwd)) {
        cwd = options.cwd;
      } else {
        // Prevent duplicate nesting when agent passes cwd that's already workspace-relative
        const normalizedWorkingDir = path.resolve(this.sandbox.workingDirectory);
        const normalizedOptionsCwd = path.resolve(options.cwd);
        // Check if path is already under workspace (exact match or nested subpath)
        const isAlreadyWorkspacePath =
          normalizedOptionsCwd === normalizedWorkingDir ||
          normalizedOptionsCwd.startsWith(`${normalizedWorkingDir}${path.sep}`);

        cwd = isAlreadyWorkspacePath ? normalizedOptionsCwd : path.resolve(this.sandbox.workingDirectory, options.cwd);
      }
    }
    let env = this.sandbox.buildEnv(options.env);
    const invocation = options.originalInvocation;
    // Argv invocations are joined with POSIX quoting (see MastraSandbox.executeCommand),
    // which cmd.exe can't parse, so route them through a POSIX shell when one exists.
    // Plain string commands are caller-authored and keep using cmd.exe, as do argv
    // calls to Windows command interpreters, whose `/c`-style switches need cmd.exe.
    const posixShell =
      isWindows &&
      this.sandbox.isolation === 'none' &&
      invocation !== undefined &&
      !/^(cmd|powershell|pwsh)(\.exe)?$/i.test(path.win32.basename(invocation.command))
        ? findWindowsPosixShell(env.PATH)
        : undefined;
    const usesBash = posixShell !== undefined && !/^cmd(\.exe)?$/i.test(path.win32.basename(posixShell));
    if (usesBash) {
      // Stop Git Bash/MSYS2 from rewriting `/F`-style switches and paths passed to native tools.
      env = { MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*', ...env };
    }
    // Preserve the script as one argument instead of letting cmd.exe interpret its operators.
    const directShell =
      isWindows &&
      this.sandbox.isolation === 'none' &&
      invocation !== undefined &&
      /^(sh|sh\.exe)$/i.test(path.win32.basename(invocation.command)) &&
      invocation.args[0] === '-c' &&
      invocation.args.length >= 2;
    const commandShell = this.sandbox.commandShell;
    const wrapped = commandShell
      ? { command: commandShell, args: ['-c', withRaisedOomScore(command)] }
      : directShell
        ? {
            command: usesBash && /^sh(\.exe)?$/i.test(invocation.command) ? posixShell : invocation.command,
            args: invocation.args,
          }
        : usesBash && invocation
          ? // Quote the program too: bash reads the backslashes in C:\tools\node.exe as escapes.
            { command: [invocation.command, ...invocation.args].map(shellQuote).join(' '), args: [] }
          : this.sandbox.wrapCommandForIsolation(withRaisedOomScore(command));

    // Base options shared across all platforms.
    //
    // `stdinMode: 'ignore'` closes the child's stdin at spawn so it sees EOF
    // immediately. Without it, a stdin-reading command (e.g. `rg` with no path
    // argument) blocks forever waiting for input nothing will ever send, and the
    // caller hangs. Callers that need to drive the process's stdin (`spawn` for
    // an LSP server) keep the default writable pipe.
    const stdio = options.stdinMode === 'ignore' ? (['ignore', 'pipe', 'pipe'] as const) : ('pipe' as const);
    const baseOptions = {
      cwd,
      env,
      stdio,
      // Don't throw on non-zero exit — we handle exit codes ourselves.
      reject: false,
      // Don't buffer output — we stream it via ProcessHandle callbacks.
      buffer: false,
      // Don't strip newlines — preserve raw output for ProcessHandle accumulation.
      stripFinalNewline: false,
      // Don't extend process.env — the sandbox controls the full environment via buildEnv().
      extendEnv: false,
    };

    let execaOptions: ExecaOptions;

    if (isWindows) {
      // On Windows, `detached: true` opens a new console window (visible cmd.exe
      // popup) and breaks stdout/stderr piping. A shell without `detached`
      // pipes stdout/stderr back to the parent process without any visible window.
      // Node runs a non-cmd shell as `<shell> -c "<command>"`.
      //
      // Process tree killing uses `taskkill /T` instead of Unix process groups.
      execaOptions = {
        ...baseOptions,
        shell: !directShell && this.sandbox.isolation === 'none' && (posixShell ?? true),
        windowsHide: true,
      };
    } else {
      // On Unix, `detached: true` creates a new process group so we can kill the
      // entire tree via `process.kill(-pid, signal)`.
      //
      // Non-isolated: use shell mode so the host shell interprets the command string
      // (pipes, redirects, chaining, etc.). Isolated (seatbelt/bwrap): the wrapper
      // already includes `sh -c` inside the sandbox, so we spawn the wrapper directly.
      execaOptions = {
        ...baseOptions,
        detached: true,
        shell: !commandShell && this.sandbox.isolation === 'none',
      };
    }

    const execa = await getExeca();
    const subprocess = execa(wrapped.command, wrapped.args, execaOptions);

    // execa sets pid synchronously when the process spawns successfully.
    // If pid is undefined, the spawn failed (bad cwd, missing command, etc.).
    // Await the subprocess to get execa's detailed error message.
    if (!subprocess.pid) {
      const result = await subprocess;
      throw new Error(result.message || 'Process failed to spawn');
    }

    const handle = new LocalProcessHandle(subprocess, subprocess.pid, Date.now(), options, this.outputEncoding);
    this._tracked.set(handle.pid, handle);
    return handle;
  }

  async list(): Promise<ProcessInfo[]> {
    return Array.from(this._tracked.values()).map(handle => ({
      pid: handle.pid,
      running: handle.exitCode === undefined,
      exitCode: handle.exitCode,
    }));
  }
}
