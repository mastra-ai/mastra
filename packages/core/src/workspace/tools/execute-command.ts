import path from 'node:path';
import { z } from 'zod/v4';
import { browserCliHandler } from '../../browser/cli-handler';
import { createTool } from '../../tools';
import { WORKSPACE_TOOLS } from '../constants';
import { SandboxFeatureNotSupportedError } from '../errors';
import { commandFailureReason, isSandboxAsleepError } from '../sandbox/errors';
import type { CommandFailureReason } from '../sandbox/errors';
import { MastraSandbox } from '../sandbox/mastra-sandbox';
import {
  DEFAULT_MAX_RETAINED_PROCESS_OUTPUT_BYTES,
  RetainedOutputBuffer,
} from '../sandbox/process-manager/process-handle';
import type { ProcessHandle } from '../sandbox/process-manager/process-handle';
import type { WorkspaceSandbox } from '../sandbox/sandbox';
import type { CommandResult } from '../sandbox/types';
import type { Workspace } from '../workspace';
import { coerceNumericString, emitWorkspaceMetadata, requireSandbox } from './helpers';
import { DEFAULT_TAIL_LINES, noteDroppedOutput, truncateOutput, sandboxToModelOutput } from './output-helpers';
import { startWorkspaceSpan } from './tracing';
import type { ExecuteCommandToolConfig } from './types';

/**
 * Base input schema for execute_command (no background param).
 * Extended with `background` in tools.ts when sandbox.processes exists.
 */
export const executeCommandInputSchema = z.object({
  command: z
    .string()
    .describe('The shell command to execute (e.g., "npm install", "ls -la src/", "cat file.txt | grep error")'),
  timeout: z
    .preprocess(coerceNumericString, z.number())
    .nullish()
    .describe('Maximum execution time in seconds. Example: 60 for 1 minute.'),
  cwd: z.string().nullish().describe('Working directory for the command'),
  tail: z
    .preprocess(coerceNumericString, z.number().int())
    .nullish()
    .describe(
      `For foreground commands: limit output to the last N lines, similar to tail -n. Defaults to ${DEFAULT_TAIL_LINES}. Use 0 for no limit.`,
    ),
});

/** Schema with background param included. */
export const executeCommandWithBackgroundSchema = executeCommandInputSchema.extend({
  background: z.boolean().optional().describe(backgroundArgDescription(false)),
});

function backgroundArgDescription(notifyOnExit: boolean) {
  return `Run the command in the background. Returns a PID immediately instead of waiting for completion. ${
    notifyOnExit
      ? 'When the result says so, you are notified when it exits; use get_process_output to check on it before then.'
      : 'Use get_process_output to check on it later.'
  }`;
}

// Listed first so models write the summary before the command itself.
const descriptionShape = {
  description: z
    .string()
    .min(1)
    .describe(
      'Short plain-language description of what this command does, shown to the user in place of the raw command (5-10 words, e.g. "Running the auth unit tests"). Write it first, before `command` and the other arguments, so the user sees it while the rest of the call streams in. Write it as the next step in an ongoing narrative: it can build on your previous commands implicitly, e.g. after "Searching open PRs for failing CI" the next command can be "Drilling into the first of 15 failures".',
    ),
};

/** Base schema with a required leading `description` (used when `requireDescription` is set). */
export const executeCommandWithDescriptionSchema = z.object({
  ...descriptionShape,
  ...executeCommandInputSchema.shape,
});

/** Background schema with a required leading `description`. */
export const executeCommandWithDescriptionAndBackgroundSchema = z.object({
  ...descriptionShape,
  ...executeCommandWithBackgroundSchema.shape,
});

// Leave headroom below Linux's 128 KiB per-argument limit for inline dispatch.
const MAX_PIPEFAIL_DISPATCH_BYTES = 120 * 1024;

/** A command whose final pipeline stage is `tail`, e.g. `make test 2>&1 | tail -20`. */
const TRAILING_TAIL_PIPE = /(?:^|[^|])\|\s*tail(?:\s[^|;&]*)?$/;

/** Text spans of the final top-level pipeline's stages; the last stage is `tail`. */
type PipelineStages = { start: number; end: number }[];

const OPAQUE_COMMANDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'for',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  'select',
  'function',
  'time',
  'coproc',
  'eval',
  '.',
  'source',
  'alias',
  'unalias',
  'trap',
  'command',
  'builtin',
  'enable',
  'shopt',
  'local',
  'declare',
  'typeset',
  'readonly',
]);

/** Recognize only simple commands, list separators, and statically known redirections. */
function findTailPipelineStages(src: string): PipelineStages | undefined {
  const redirection = /(\d*)(>>|>\||>&|<&|<>|[<>])/y;
  if (src.includes('__mastra_pf_')) return undefined;
  let stageStarts = [0];
  let commandName: string | undefined;
  let hasStage = false;
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === ' ' || c === '\t') {
      i++;
      continue;
    }
    if (c === '\n' && !hasStage) {
      i++;
      continue;
    }
    if (c === '|' || c === '&' || c === ';' || c === '\n') {
      if (!hasStage) return undefined;
      const next = src[i + 1];
      if ((c === '&' && next !== '&') || (c === '|' && next === '&') || (c === ';' && next === ';')) {
        return undefined;
      }
      i += (c === '|' || c === '&') && next === c ? 2 : 1;
      if (c === '|' && next !== '|') stageStarts.push(i);
      else stageStarts = [i];
      commandName = undefined;
      hasStage = false;
      continue;
    }
    if ('#()'.includes(c)) return undefined;

    redirection.lastIndex = i;
    const redirect = redirection.exec(src);
    if (redirect) {
      const [, fd, operator] = redirect;
      if (!/^[0-7]?$/.test(fd!) || src.startsWith('<<', i + fd!.length)) return undefined;
      i = redirection.lastIndex;
      while (src[i] === ' ' || src[i] === '\t') i++;
      const end = scanSimpleWord(src, i);
      if (end === undefined || end === i) return undefined;
      const target = src.slice(i, end);
      if (operator === '>&' || operator === '<&') {
        if (!/^[0-7-]$/.test(target)) return undefined;
      } else if (!/^[\w./-]+$/.test(target) || target.includes('/fd/')) {
        return undefined;
      }
      i = end;
      hasStage = true;
      continue;
    }

    const end = scanSimpleWord(src, i);
    if (end === undefined || end === i) return undefined;
    const word = src.slice(i, end);
    // Bash can allocate a dynamic descriptor with `{name}>file`.
    if (/^\{\w+\}$/.test(word) && (src[end] === '>' || src[end] === '<')) return undefined;
    if (!commandName && !/^[A-Za-z_]\w*=/.test(word)) {
      if (!/^(?::|[\w./-]+)$/.test(word) || OPAQUE_COMMANDS.has(word)) return undefined;
      commandName = word;
    } else if (commandName === 'exec' || (commandName === 'set' && word !== '-e' && word !== '+e')) {
      return undefined;
    }
    hasStage = true;
    i = end;
  }
  if (stageStarts.length < 2 || commandName !== 'tail') return undefined;
  return stageStarts.map((start, index) => ({
    start,
    end: index + 1 < stageStarts.length ? stageStarts[index + 1]! - 1 : src.length,
  }));
}

/**
 * Skip ordinary quotes, escapes and simple parameters, but not embedded shell programs. `$_` is not
 * simple: the stage wrapper runs a command first, so bash would expand it to the wrapper's argument.
 */
function scanSimpleWord(src: string, from: number): number | undefined {
  const parameter = /\$(?:\{(?:[A-Za-z]\w*|_\w+|\d+|[?#!*@$-])\}|[A-Za-z]\w*|_\w+|[0-9?#!*@$-])/y;
  let doubleQuoted = false;
  for (let i = from; i < src.length; i++) {
    const c = src[i]!;
    if (!doubleQuoted && ' \t\n;&|()<>'.includes(c)) return i;
    if (c === '"') {
      doubleQuoted = !doubleQuoted;
    } else if (c === "'" && !doubleQuoted) {
      i = src.indexOf("'", i + 1);
      if (i === -1) return undefined;
    } else if (c === '\\') {
      if (i + 1 === src.length || src[i + 1] === '\n') return undefined;
      i++;
    } else if (c === '`') {
      return undefined;
    } else if (c === '$') {
      parameter.lastIndex = i;
      if (!parameter.test(src)) return undefined;
      i = parameter.lastIndex - 1;
    }
  }
  return doubleQuoted ? undefined : src.length;
}

/**
 * POSIX shells report a pipeline's status from its last command, so `cmd | tail -N` exits 0 even
 * when `cmd` fails. For pipelines ending in `tail`, report the status of the last failing stage
 * instead, as `pipefail` does. `tail` reads all of its input, so upstream commands are not cut off
 * by SIGPIPE.
 *
 * On shells with native `pipefail`, run the original pipeline. On older dash, emulate it for
 * supported final pipelines by collecting upstream statuses on fd 9 and forwarding stdout on fd 8.
 * Only simple commands and static redirections are eligible. Compound syntax, runtime shell
 * interpretation, substitutions, and ambiguous or reserved file descriptors run unchanged after the
 * guard. Unknown launchers use an inline in-shell dispatch only when both branches fit.
 * Launchers known to lack pipefail need only one copy. If the generated script exceeds the
 * byte budget, leave the command unchanged after the native guard. Windows cmd.exe is unaffected.
 */
function reportUpstreamPipelineFailure(command: string, sandbox: WorkspaceSandbox): string {
  if (sandbox.provider === 'local' && process.platform === 'win32') return command;
  const trimmed = command.trimEnd();
  if (!TRAILING_TAIL_PIPE.test(trimmed.trim())) return command;
  const guard = '(set -o pipefail) 2>/dev/null && set -o pipefail; ';
  if (sandbox.nativePipefail === true) return 'command set -o pipefail; ' + command;
  const stages = findTailPipelineStages(trimmed);
  if (!stages) return guard + command;

  const before = trimmed.slice(0, stages[0]!.start);
  const after = command.slice(trimmed.length);
  const emulated = emulatePipefail(stages.map(({ start, end }) => trimmed.slice(start, end)));
  const separator = /^$|\s$/.test(before) ? '' : ' ';
  // Share the prefix so list operators, the previous status and source lines stay intact.
  const script =
    sandbox.nativePipefail === false
      ? guard + before + separator + emulated + after
      : 'if (set -o pipefail) 2>/dev/null; then __mastra_pf_probe=0; set -o pipefail; ' +
        'else __mastra_pf_probe=$?; (exit "$__mastra_pf_probe") && :; fi; ' +
        before +
        separator +
        'case "$__mastra_pf_probe" in 0) ' +
        trimmed.slice(before.length) +
        ' ;; *) ' +
        emulated +
        ' ;; esac' +
        after;
  return Buffer.byteLength(script) <= MAX_PIPEFAIL_DISPATCH_BYTES ? script : guard + command;
}

function emulatePipefail(stages: string[]): string {
  // Restore both the previous `$?` and `errexit` before expanding each stage's words. Protect the
  // restoration itself from `errexit`; the stage that follows still runs with the caller's setting.
  const wrappedStages = stages.map((stage, index) => {
    const wrapped = `( command eval "$__mastra_pf_init" && :; ${stage} ) 8>&- 9>&-`;
    return index === stages.length - 1 ? wrapped : `{ ${wrapped}; command printf '${index + 1}:%s ' "$?" >&9; }`;
  });
  const rightToLeft = stages
    .slice(1)
    .map((_, index) => stages.length - index - 1)
    .join(' ');
  // Remove exactly one record per stage, without evaluating status data as shell code. Missing,
  // malformed or extra records report a wrapper failure instead of a successful pipeline.
  return (
    `{ __mastra_pf_init="(exit $?)"; ` +
    `case $- in *e*) __mastra_pf_init="set -e; $__mastra_pf_init";; esac; ` +
    `if { command exec 8>&1; } 2>/dev/null; then __mastra_pf_stdout=8; else __mastra_pf_stdout=-; fi; ` +
    `__mastra_pf_status=$(set +e; { ${wrappedStages.join(' | ')}; } 9>&1 >&"$__mastra_pf_stdout"); ` +
    `( __mastra_pf_exit=$?; __mastra_pf_status=" $__mastra_pf_status"; ` +
    `for __mastra_pf_n in ${rightToLeft}; do __mastra_pf_key=" $__mastra_pf_n:"; ` +
    `__mastra_pf_value=\${__mastra_pf_status#*"$__mastra_pf_key"}; ` +
    `case $__mastra_pf_value in "$__mastra_pf_status") exit 125;; esac; ` +
    `__mastra_pf_code=\${__mastra_pf_value%% *}; ` +
    `case $__mastra_pf_code in [0-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-5]) ;; *) exit 125;; esac; ` +
    `__mastra_pf_status=\${__mastra_pf_status%%"$__mastra_pf_key"*}\${__mastra_pf_value#"$__mastra_pf_code"}; ` +
    `[ "$__mastra_pf_exit" -ne 0 ] || __mastra_pf_exit=$__mastra_pf_code; done; ` +
    `[ "$__mastra_pf_status" = ' ' ] || exit 125; exit "$__mastra_pf_exit" ); } 8>&-`
  );
}

const ABORTED_COMMAND_NOTE =
  'Command aborted: the run was cancelled (by the user or system) while this command was running, so it was killed before it finished.';
const CANCELLED_RUN_NOTE = 'The run was cancelled (by the user or system) while this command was running.';

/** What the agent can do about a command the sandbox itself failed. */
const FAILURE_REASON_NOTES: Partial<Record<CommandFailureReason, string>> = {
  sandbox_unresponsive:
    'The sandbox stopped responding, usually because it ran out of memory or CPU (for example, several builds or test runs at once). Run fewer jobs at once. If even simple commands keep failing, restart the sandbox.',
  sandbox_gone: 'The sandbox was shut down while this command ran. Restart the sandbox to keep working.',
  connection_lost:
    'The connection to the sandbox dropped and could not be restored. The command may still be running. If commands keep failing, restart the sandbox.',
  sandbox_start_failed:
    'The sandbox failed to start, so this command did not run. The error below says why. Restart the sandbox; if its setup itself is broken, recreate it.',
};

/** Format command streams consistently with get_process_output. */
function formatCommandOutput(stdout: string, stderr: string): string[] {
  const parts: string[] = [];

  if (stdout && stderr) {
    parts.push('stdout:', stdout, '', 'stderr:', stderr);
  } else if (stdout) {
    parts.push(stdout);
  } else if (stderr) {
    parts.push('stderr:', stderr);
  }

  return parts;
}

/** Append a terminal status after one blank line without altering streamed output. */
function appendTerminalLine(parts: string[], terminalLine: string): string {
  if (parts.length === 0) return terminalLine;

  const output = parts.join('\n');
  const separator = output.endsWith('\n\n') ? '' : output.endsWith('\n') ? '\n' : '\n\n';
  return `${output}${separator}${terminalLine}`;
}

/** A wait as `30 seconds` or `5 minutes`. */
export function formatWait(ms: number) {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds % 60 === 0) return `${seconds / 60} minute${seconds === 60 ? '' : 's'}`;
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}

/** Processes whose exit will be reported to the agent that started them. */
const exitNotified = new WeakSet<ProcessHandle>();

/** Processes whose exit get_process_output already handed to the agent. */
const exitSeen = new WeakSet<ProcessHandle>();
/** How many get_process_output reads are waiting on each process's exit. */
const exitWatchers = new WeakMap<ProcessHandle, number>();

/** get_process_output returned this process's exit, so the exit notification would tell the agent nothing new. */
export function markExitSeen(handle: ProcessHandle): void {
  exitSeen.add(handle);
}

/** A get_process_output read starts (`1`) or stops (`-1`) waiting on this process's exit. */
export function watchExit(handle: ProcessHandle, delta: 1 | -1): void {
  exitWatchers.set(handle, (exitWatchers.get(handle) ?? 0) + delta);
}

/** Whether the agent saw, or is about to see, the exit through get_process_output. */
function exitReachesAgent(handle: ProcessHandle): boolean {
  return exitSeen.has(handle) || (exitWatchers.get(handle) ?? 0) > 0;
}

/** Whether the agent that started this process will be notified when it exits. */
export function willNotifyOnExit(handle: ProcessHandle): boolean {
  return exitNotified.has(handle);
}
/** Output lines included in a process-exit notification. */
const EXIT_NOTIFICATION_TAIL_LINES = 20;

/** The agent, thread and run that started a process, so hosts can route its exit notice back. */
type BackgroundProcessOwner = ReturnType<typeof processOwner>;

// Empty ids count as missing: the tool builder passes `agentId: ''` when there is
// no agent id. Direct `execute()` calls pass the thread and resource at the top level.
function processOwner(context: any) {
  return {
    agentId: context?.agent?.agentId || undefined,
    threadId: context?.agent?.threadId || context?.threadId || undefined,
    resourceId: context?.agent?.resourceId || context?.resourceId || undefined,
    runId: context?.runId || undefined,
  };
}

/**
 * Watch a process the agent is no longer waiting on: run the configured `onExit`
 * callback and, unless disabled, notify the agent that spawned it, which wakes an
 * idle thread. Runs after the tool has returned, so every failure is logged rather
 * than thrown.
 */
function observeExit(
  handle: ProcessHandle,
  {
    command,
    context,
    workspace,
    owner,
  }: { command: string; context: any; workspace: Workspace; owner: BackgroundProcessOwner },
) {
  const toolCallId = context?.agent?.toolCallId;
  const bgConfig = workspace.getToolsConfig()?.[WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND]?.backgroundProcesses;
  const target = exitNotificationTarget(context, bgConfig?.notifyOnExit);
  if (!bgConfig?.onExit && !target) return;
  if (target) exitNotified.add(handle);

  void waitThroughSleeps(handle, async () => {
    if (!target) return;
    try {
      await notifyAgentOfSleep(target, handle.pid, command);
    } catch (notifyError) {
      workspace.logger?.warn('Could not notify the agent that the sandbox went to sleep', {
        error: notifyError,
        pid: handle.pid,
        toolCallId,
      });
    }
  })
    .then(async result => {
      if (bgConfig?.onExit) {
        try {
          await bgConfig.onExit({
            pid: handle.pid,
            exitCode: result.exitCode,
            stdout: result.stdout,
            stderr: result.stderr,
            stdoutTruncated: result.stdoutTruncated,
            stderrTruncated: result.stderrTruncated,
            stdoutDroppedBytes: result.stdoutDroppedBytes,
            stderrDroppedBytes: result.stderrDroppedBytes,
            killedByAbort: handle.killedByAbort,
            toolCallId,
            ...owner,
          });
        } catch (callbackError) {
          workspace.logger?.error('Background process onExit callback threw', {
            error: callbackError,
            pid: handle.pid,
            toolCallId,
          });
        }
      }
      if (!target) return;
      // Cancelling the run killed it: record that on the thread for the agent's next
      // turn, without starting a run the user just stopped. A get_process_output read
      // waiting on the exit was cancelled with the run, so its result never reached the agent.
      const cancelled = handle.killedByAbort === true;
      if (!cancelled && exitReachesAgent(handle)) return;
      // Stopped with kill_process: the agent did it and already saw the output.
      if (result.killed && !result.timedOut && !cancelled) return;
      try {
        await notifyAgentOfExit(target, handle.pid, command, result, cancelled);
      } catch (notifyError) {
        workspace.logger?.warn('Could not notify the agent that a background process exited', {
          error: notifyError,
          pid: handle.pid,
          toolCallId,
        });
      }
    })
    .catch(observeError => {
      // Observation failures never synthesize a successful exit.
      workspace.logger?.error('Failed to observe background process exit', {
        error: observeError,
        pid: handle.pid,
        toolCallId,
      });
    });
}

/**
 * Run a foreground command, but stop waiting on it after `detachMs`: the agent gets
 * the handle back and the command keeps running. The run's abort signal stops the
 * command only while the agent is still waiting on it.
 */
async function runUntilDetached(
  processes: NonNullable<Workspace['sandbox']>['processes'] & {},
  command: string,
  options: {
    cwd?: string;
    timeout?: number;
    abortSignal?: AbortSignal;
    detachMs: number;
    onStdout: (data: string) => Promise<void>;
    onStderr: (data: string) => Promise<void>;
  },
): Promise<{ result: CommandResult } | { detached: ProcessHandle }> {
  let waiting = true;
  const stop = new AbortController();
  const forwardAbort = () => stop.abort(options.abortSignal?.reason);
  if (options.abortSignal?.aborted) forwardAbort();
  else options.abortSignal?.addEventListener('abort', forwardAbort, { once: true });

  let timer: Parameters<typeof clearTimeout>[0];
  try {
    const handle = await processes.spawn(command, {
      cwd: options.cwd,
      timeout: options.timeout,
      // The agent can't drive stdin, so a command reading it would never exit.
      stdinMode: 'ignore',
    });
    const wait = () =>
      handle.wait({
        abortSignal: stop.signal,
        // Once detached, the output is read through get_process_output instead.
        onStdout: data => void (waiting && options.onStdout(data).catch(() => {})),
        onStderr: data => void (waiting && options.onStderr(data).catch(() => {})),
      });
    const exited = (async () => {
      for (;;) {
        try {
          return await wait();
        } catch (error) {
          // The agent is still waiting on this command, so a sandbox that slept under it is
          // woken by waiting again on the same process. After detaching, observeExit handles it.
          if (!waiting || !isSandboxAsleepError(error)) throw error;
        }
      }
    })();
    const detached = new Promise<undefined>(resolve => {
      // A longer delay than setTimeout supports would fire immediately.
      timer = setTimeout(resolve, Math.min(options.detachMs, 2 ** 31 - 1));
    });
    let result: CommandResult | undefined;
    try {
      result = await Promise.race([exited, detached]);
    } catch (error) {
      // The agent gets no PID, so nothing could stop it later. Not awaited: the sandbox may be unreachable.
      void handle.kill().catch(() => {});
      processes.release(handle.pid);
      throw error;
    }
    if (result) {
      // Finished in the foreground: no PID went to the agent, so nothing will read it later,
      // or stop a process the command left behind.
      if (handle.exitCode === undefined) await handle.kill();
      processes.release(handle.pid);
      return { result };
    }
    // Keep a later rejection from surfacing as unhandled; observeExit reports it.
    exited.catch(() => {});
    return { detached: handle };
  } finally {
    waiting = false;
    clearTimeout(timer);
    options.abortSignal?.removeEventListener('abort', forwardAbort);
  }
}

/** The timeout a sandbox's own `executeCommand` applies when the caller gives none. */
function foregroundTimeoutOf(sandbox: WorkspaceSandbox): number | undefined {
  return sandbox instanceof MastraSandbox ? sandbox['defaultCommandTimeout'] : undefined;
}

type ExitNotificationTarget = {
  mastra: { getAgentById: (id: string) => any };
  agentId: string;
  resourceId: string;
  threadId: string;
  toolCallId?: string;
};

/** The agent thread that spawned the process, captured now because the exit outlives this call. */
function exitNotificationTarget(context: any, enabled: boolean | undefined): ExitNotificationTarget | undefined {
  if (enabled !== true) return undefined;
  const { agentId, resourceId, threadId } = processOwner(context);
  const mastra = context?.mastra;
  if (!agentId || !resourceId || !threadId || typeof mastra?.getAgentById !== 'function') return undefined;
  return { mastra, agentId, resourceId, threadId, toolCallId: context?.agent?.toolCallId };
}

/**
 * `handle.wait()`, carried across sandbox sleeps. A sleep calls `onSleep` and waits for a
 * later wait to get through (the agent waking the sandbox) instead of waking it itself.
 */
async function waitThroughSleeps(handle: ProcessHandle, onSleep: () => Promise<void>): Promise<CommandResult> {
  for (;;) {
    try {
      return await handle.wait();
    } catch (error) {
      if (!isSandboxAsleepError(error) || !error.woken) throw error;
      await onSleep();
      await error.woken;
    }
  }
}

async function notifyAgentOfSleep(target: ExitNotificationTarget, pid: string, command: string) {
  const agent = target.mastra.getAgentById(target.agentId);
  const sent = await agent.sendNotificationSignal(
    {
      source: 'workspace',
      kind: 'sandbox-asleep',
      priority: 'high',
      summary: `The sandbox went to sleep while background process ${pid} (\`${command}\`) was running. It's paused, not ended. Call get_process_output on ${pid} with waitSeconds to wake the sandbox and keep waiting on it.`,
      sourceId: pid,
      payload: { pid, command },
    },
    { resourceId: target.resourceId, threadId: target.threadId },
  );
  await Promise.all([sent.persisted, sent.accepted].filter(Boolean));
}

async function notifyAgentOfExit(
  target: ExitNotificationTarget,
  pid: string,
  command: string,
  result: CommandResult,
  cancelled: boolean,
) {
  const agent = target.mastra.getAgentById(target.agentId);
  const output = formatCommandOutput(
    await truncateOutput(result.stdout, EXIT_NOTIFICATION_TAIL_LINES),
    await truncateOutput(result.stderr, EXIT_NOTIFICATION_TAIL_LINES),
  ).join('\n');
  const status = cancelled
    ? 'was stopped when the run was cancelled'
    : result.timedOut
      ? 'timed out'
      : `exited with code ${result.exitCode}`;
  const summary = [`Background process ${pid} (\`${command}\`) ${status}.`, output && `Last output:\n${output}`]
    .filter(Boolean)
    .join('\n\n');

  const sent = await agent.sendNotificationSignal(
    {
      source: 'workspace',
      kind: 'process-exit',
      priority: 'high',
      summary,
      sourceId: pid,
      dedupeKey: `process-exit:${target.toolCallId ?? ''}:${pid}`,
      payload: {
        pid,
        command,
        exitCode: result.exitCode,
        success: result.success,
        timedOut: result.timedOut,
        cancelled,
      },
    },
    {
      resourceId: target.resourceId,
      threadId: target.threadId,
      ...(cancelled ? { ifActive: { behavior: 'persist' as const }, ifIdle: { behavior: 'persist' as const } } : {}),
    },
  );
  await Promise.all([sent.persisted, sent.accepted].filter(Boolean));
}

/**
 * The directory the workspace's file tools resolve relative paths against, when its
 * filesystem is sandbox-backed and reports one. Only the configured filesystem is
 * consulted: a dynamic filesystem resolver is not invoked just to learn a default cwd, so
 * a sandbox-only tool call still resolves nothing it did not resolve before. Every absent
 * case — no filesystem, no capability — falls back to `undefined`, which keeps the
 * sandbox's own default cwd exactly as before.
 */
async function resolveDefaultCwd(workspace: Workspace): Promise<string | undefined> {
  try {
    const root = await workspace.filesystem?.getCommandCwd?.();
    return root?.startsWith('/') ? root : undefined;
  } catch {
    // A filesystem that cannot answer must not fail the command: run it with today's default.
    return undefined;
  }
}

/**
 * The cwd a command actually runs in. An explicit absolute `cwd` wins, a relative one is
 * resolved under the default root so it means the same thing as a relative path passed to
 * the file tools, and an omitted `cwd` becomes the default root.
 */
function resolveCommandCwd(cwd: string | undefined, defaultCwd: string | undefined): string | undefined {
  if (!cwd) return defaultCwd;
  if (cwd.startsWith('/')) return cwd;
  return defaultCwd ? path.posix.join(defaultCwd, cwd) : cwd;
}

/** Shared execute function used by both foreground-only and background-capable tool variants. */
async function executeCommand(input: Record<string, any>, context: any) {
  let { command } = input;
  const { cwd, tail } = input;
  const timeout = input.timeout != null ? (input.timeout as number) * 1000 : undefined;
  const background = input.background as boolean | undefined;
  const { workspace, sandbox } = requireSandbox(context);
  // Commands and file tools must resolve relative paths against the same directory, or a
  // file written by a shell command is invisible to the file tools (and to the plan card).
  const effectiveCwd = resolveCommandCwd(cwd, await resolveDefaultCwd(workspace));

  // Lazy browser launch and CDP URL injection for browser CLI commands
  const browser = workspace.browser;
  const { browserClis, usingExternalCdp, externalCdpUrl } = browserCliHandler.analyzeCommand(command);

  if (browser && browserClis.length > 0 && !usingExternalCdp) {
    const threadId = context?.agent?.threadId ?? context?.threadId ?? 'default';

    // Launch browser if not already running (for this thread if thread-scoped)
    if (!browser.isBrowserRunning(threadId)) {
      await browser.launch(threadId);
    }

    const cdpUrl = browser.getCdpUrl(threadId);
    const browserId = browser.id;

    if (cdpUrl) {
      // Run warmup commands for CLIs that need them
      const warmups = browserCliHandler.getWarmupCommands(browserId, browserClis, cdpUrl, threadId);
      for (const { cliName, command: warmupCmd } of warmups) {
        try {
          if (sandbox.executeCommand) {
            await sandbox.executeCommand(warmupCmd, [], { timeout: 10000 });
          }
          // Only mark as warmed up after successful warmup
          browserCliHandler.markWarmedUp(browserId, cliName, threadId);
          // Register cleanup when browser closes
          browserCliHandler.registerWarmupCleanup(browserId, cliName, threadId, browser);
        } catch {
          // Don't mark as warmed up - will retry on next command
          // This allows recovery if the CLI daemon wasn't ready
        }
      }

      // Inject CDP URL into all browser CLI commands in the chain
      command = browserCliHandler.injectCdpUrl(command, cdpUrl, threadId);
    }
  } else if (browser && browserClis.length > 0 && usingExternalCdp && externalCdpUrl) {
    // Agent is using their own external CDP - connect BrowserViewer to it for screencast
    const threadId = context?.agent?.threadId ?? context?.threadId ?? 'default';
    try {
      await browser.connectToExternalCdp(externalCdpUrl, threadId);
    } catch {
      // Non-fatal - agent can still use the external CDP, just no screencast
    }
  }

  await emitWorkspaceMetadata(context, WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND);
  const toolCallId = context?.agent?.toolCallId;
  const toolConfig = workspace.getToolsConfig()?.[WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND];
  const tokenLimit = toolConfig?.maxOutputTokens;
  const tokenFrom = 'sandwich' as const;

  const span = startWorkspaceSpan(context, workspace, {
    category: 'sandbox',
    operation: background ? 'spawnProcess' : 'executeCommand',
    input: { command, cwd: effectiveCwd, timeout: input.timeout, background },
    attributes: { sandboxProvider: sandbox.provider },
  });

  // Background mode: spawn via process manager and return immediately
  if (background) {
    if (!sandbox.processes) {
      const err = new SandboxFeatureNotSupportedError('processes');
      span.error(err);
      throw err;
    }

    const bgConfig = toolConfig?.backgroundProcesses;

    // Resolve abort signal: undefined = use context signal (from agent), null/false = disabled
    const bgAbortSignal =
      bgConfig?.abortSignal === undefined ? context?.abortSignal : bgConfig.abortSignal || undefined;

    // Lets hosts route exit notices to the run and thread that started the process.
    const owner = processOwner(context);

    // Use `let` so callbacks can reference handle.pid via closure.
    // spawn() resolves before any data events fire (Node event loop guarantees this).
    let handle: Awaited<ReturnType<typeof sandbox.processes.spawn>>;
    handle = await sandbox.processes.spawn(command, {
      cwd: effectiveCwd,
      timeout: timeout ?? undefined,
      abortSignal: bgAbortSignal,
      // A background process collects output rather than being driven over stdin,
      // so close stdin at spawn. Otherwise `rg`/`grep`/`cat` with no path argument
      // reads stdin and never exits.
      stdinMode: 'ignore',
      onStdout: bgConfig?.onStdout
        ? (data: string) => bgConfig.onStdout!(data, { pid: handle.pid, toolCallId, ...owner })
        : undefined,
      onStderr: bgConfig?.onStderr
        ? (data: string) => bgConfig.onStderr!(data, { pid: handle.pid, toolCallId, ...owner })
        : undefined,
    });

    // The command as the agent wrote it: `command` may now carry the browser's CDP URL.
    observeExit(handle, { command: input.command, context, workspace, owner });

    span.end({ success: true }, { pid: Number(handle.pid) || undefined });
    const notified = exitNotificationTarget(context, bgConfig?.notifyOnExit)
      ? ". You'll be notified when it exits"
      : '';
    return `Started background process (PID: ${handle.pid})${notified}`;
  }

  // Foreground mode: execute and wait for completion
  if (!sandbox.executeCommand) {
    const err = new SandboxFeatureNotSupportedError('executeCommand');
    span.error(err);
    throw err;
  }

  const startedAt = Date.now();
  // Bounded copies used only on the error path, where the sandbox result is unavailable.
  // Unbounded accumulation here crashes the process with RangeError on very large output.
  const stdout = new RetainedOutputBuffer(DEFAULT_MAX_RETAINED_PROCESS_OUTPUT_BYTES);
  const stderr = new RetainedOutputBuffer(DEFAULT_MAX_RETAINED_PROCESS_OUTPUT_BYTES);
  // Snapshot the abort state when the command settles: an abort that lands afterwards
  // (while the result is being reported) did not stop the command.
  let abortedWhenSettled = false;
  try {
    const onStdout = async (data: string) => {
      stdout.append(data);
      await context?.writer?.custom({
        type: 'data-sandbox-stdout',
        data: { output: data, timestamp: Date.now(), toolCallId },
        transient: true,
      });
    };
    const onStderr = async (data: string) => {
      stderr.append(data);
      await context?.writer?.custom({
        type: 'data-sandbox-stderr',
        data: { output: data, timestamp: Date.now(), toolCallId },
        transient: true,
      });
    };
    const shellCommand = reportUpstreamPipelineFailure(command, sandbox);
    const detachMs = toolConfig?.foregroundDetachMs;

    let result: CommandResult;
    if (sandbox.processes && detachMs) {
      const outcome = await runUntilDetached(sandbox.processes, shellCommand, {
        cwd: effectiveCwd,
        // The sandbox's own executeCommand applies its default timeout to a call without one; keep that.
        timeout: timeout ?? foregroundTimeoutOf(sandbox),
        abortSignal: context?.abortSignal,
        detachMs,
        onStdout,
        onStderr,
      }).finally(() => {
        abortedWhenSettled = context?.abortSignal?.aborted === true;
      });

      if ('detached' in outcome) {
        const handle = outcome.detached;
        observeExit(handle, { command: input.command, context, workspace, owner: processOwner(context) });
        span.end({ success: true }, { pid: Number(handle.pid) || undefined });
        const parts = formatCommandOutput(
          noteDroppedOutput(
            await truncateOutput(handle.stdout, tail, tokenLimit, tokenFrom),
            handle.stdoutDroppedBytes,
            'stdout',
          ),
          noteDroppedOutput(
            await truncateOutput(handle.stderr, tail, tokenLimit, tokenFrom),
            handle.stderrDroppedBytes,
            'stderr',
          ),
        );
        const notified = exitNotificationTarget(context, toolConfig?.backgroundProcesses?.notifyOnExit)
          ? " You'll be notified when it exits."
          : '';
        return appendTerminalLine(
          parts,
          `Still running after ${formatWait(detachMs)}, so it was moved to the background (PID: ${handle.pid}).${notified} Use get_process_output to check on it or kill_process to stop it.`,
        );
      }
      result = outcome.result;
    } else {
      result = await sandbox
        .executeCommand(shellCommand, [], {
          timeout: timeout ?? undefined,
          cwd: effectiveCwd,
          abortSignal: context?.abortSignal, // foreground processes use agent's abort signal
          onStdout,
          onStderr,
        })
        .finally(() => {
          abortedWhenSettled = context?.abortSignal?.aborted === true;
        });
    }
    // The exit code of an aborted command is a provider-specific kill code (LocalSandbox
    // reports 128, which also means "fatal" for git), so the abort signal is the only
    // reliable way to tell the model why it stopped. `killed: false` means the command
    // exited on its own just before the abort. Only claim a kill when the provider confirms
    // it; missing kill metadata is not confirmation that remote work stopped.
    const aborted = !result.success && abortedWhenSettled && result.killed !== false && !result.timedOut;
    // A command that exited with its own non-zero code didn't fail for a reason worth recording.
    const failureReason: CommandFailureReason | undefined = aborted
      ? 'aborted'
      : result.timedOut
        ? 'timed_out'
        : undefined;

    await context?.writer?.custom({
      type: 'data-sandbox-exit',
      data: {
        exitCode: result.exitCode,
        success: result.success,
        executionTimeMs: result.executionTimeMs,
        killed: result.killed,
        timedOut: result.timedOut,
        ...(failureReason && { reason: failureReason }),
        toolCallId,
      },
    });

    span.end(
      { success: result.success },
      {
        exitCode: result.exitCode,
        killed: result.killed,
        timedOut: result.timedOut,
        ...(failureReason && { reason: failureReason }),
      },
    );

    const stdoutForModel = noteDroppedOutput(
      await truncateOutput(result.stdout, tail, tokenLimit, tokenFrom),
      result.stdoutDroppedBytes,
      'stdout',
    );
    const stderrForModel = noteDroppedOutput(
      await truncateOutput(result.stderr, tail, tokenLimit, tokenFrom),
      result.stderrDroppedBytes,
      'stderr',
    );

    if (!result.success) {
      const parts = formatCommandOutput(stdoutForModel, stderrForModel);
      const abortNote = result.killed === true ? ABORTED_COMMAND_NOTE : CANCELLED_RUN_NOTE;
      const exitLine = `Exit code: ${result.exitCode}`;
      return appendTerminalLine(parts, aborted ? `${abortNote}\n${exitLine}` : exitLine);
    }

    return formatCommandOutput(stdoutForModel, stderrForModel).join('\n') || '(no output)';
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const reason = abortedWhenSettled ? 'aborted' : commandFailureReason(error);
    await context?.writer?.custom({
      type: 'data-sandbox-exit',
      data: {
        exitCode: -1,
        success: false,
        executionTimeMs: Date.now() - startedAt,
        // -1 is no exit code: the command could not run or be observed, and this says why.
        error: errorMessage,
        reason,
        toolCallId,
      },
    });
    span.error(error, { success: false }, { exitCode: -1, reason });
    const parts = formatCommandOutput(
      noteDroppedOutput(await truncateOutput(stdout.toString(), tail, tokenLimit, tokenFrom), stdout.dropped, 'stdout'),
      noteDroppedOutput(await truncateOutput(stderr.toString(), tail, tokenLimit, tokenFrom), stderr.dropped, 'stderr'),
    );
    const errorLine = `Error: ${errorMessage}\nExit code: -1`;
    const note = abortedWhenSettled ? CANCELLED_RUN_NOTE : FAILURE_REASON_NOTES[reason];
    return appendTerminalLine(parts, note ? `${note}\n${errorLine}` : errorLine);
  }
}

const baseDescription = `Execute a shell command in the workspace sandbox.

Examples:
  "npm install && npm run build"
  "ls -la src/"
  "cat config.json | jq '.database'"
  "cd /app && python main.py"

Usage:
- Commands run in a shell, so pipes, redirects, and chaining (&&, ||, ;) all work.
- Always quote file paths that contain spaces (e.g., cd "/path/with spaces").
- Use the timeout parameter (in seconds) to limit execution time. Behavior when omitted depends on the sandbox provider.
- Optionally use cwd to override the working directory. Commands run from the workspace directory if omitted, the same root relative file paths resolve against; a relative cwd is resolved against that directory.`;

/** Foreground-only tool (no background param in schema). */
export const executeCommandTool = createTool({
  id: WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND,
  description: baseDescription,
  inputSchema: executeCommandInputSchema,
  outputSchema: z.string(),
  execute: executeCommand,
  toModelOutput: sandboxToModelOutput,
});

/** The background tool's description, promising only what the workspace's config turns on. */
function describeBackground(config?: ExecuteCommandToolConfig) {
  const notify = config?.backgroundProcesses?.notifyOnExit === true;
  const detachMs = config?.foregroundDetachMs || undefined;
  const parts = [
    baseDescription,
    `Set background: true to run long-running commands (dev servers, watchers) without blocking. You'll get a PID to track the process${notify ? ", and, when the result says you'll be notified, a notification with its exit code and last output when it exits, so there's no need to poll it" : ''}. On a background command, timeout stops the process after that many seconds; when left out, the sandbox's default timeout (if it has one) applies.`,
  ];
  if (detachMs) {
    parts.push(
      `A foreground command still running after ${formatWait(detachMs)} moves to the background: you get its output so far and its PID${notify ? ", and a notification when it exits if the result says you'll be notified" : ''}.`,
    );
  }
  return parts.join('\n\n');
}

const backgroundDescription = describeBackground();

/** A background-capable execute_command tool whose description matches the workspace's config. */
export function configureBackgroundTool<
  T extends typeof executeCommandWithBackgroundTool | typeof executeCommandWithDescriptionAndBackgroundTool,
>(tool: T, config?: ExecuteCommandToolConfig): T {
  if (!config?.backgroundProcesses?.notifyOnExit && !config?.foregroundDetachMs) return tool;
  const schema = tool.inputSchema as typeof executeCommandWithBackgroundSchema;
  return {
    ...tool,
    description: describeBackground(config),
    inputSchema: schema.extend({
      background: z
        .boolean()
        .optional()
        .describe(backgroundArgDescription(config.backgroundProcesses?.notifyOnExit === true)),
    }),
  };
}

/** Tool with background param in schema (used when sandbox.processes exists). */
export const executeCommandWithBackgroundTool = createTool({
  id: WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND,
  description: backgroundDescription,
  inputSchema: executeCommandWithBackgroundSchema,
  outputSchema: z.string(),
  execute: executeCommand,
  toModelOutput: sandboxToModelOutput,
});

/** Foreground-only tool that requires a leading `description` arg. */
export const executeCommandWithDescriptionTool = createTool({
  id: WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND,
  description: baseDescription,
  inputSchema: executeCommandWithDescriptionSchema,
  outputSchema: z.string(),
  execute: executeCommand,
  toModelOutput: sandboxToModelOutput,
});

/** Background-capable tool that requires a leading `description` arg. */
export const executeCommandWithDescriptionAndBackgroundTool = createTool({
  id: WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND,
  description: backgroundDescription,
  inputSchema: executeCommandWithDescriptionAndBackgroundSchema,
  outputSchema: z.string(),
  execute: executeCommand,
  toModelOutput: sandboxToModelOutput,
});
