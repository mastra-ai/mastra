import { z } from 'zod/v4';
import { createTool } from '../../tools';
import { WORKSPACE_TOOLS } from '../constants';
import { SandboxFeatureNotSupportedError } from '../errors';
import { isSandboxAsleepError } from '../sandbox/errors';
import type { ProcessHandle } from '../sandbox/process-manager/process-handle';
import { markExitSeen, watchExit, willNotifyOnExit } from './execute-command';
import { coerceNumericString, emitWorkspaceMetadata, getDynamicSandboxCacheKeyHint, requireSandbox } from './helpers';
import { DEFAULT_TAIL_LINES, noteDroppedOutput, truncateOutput, sandboxToModelOutput } from './output-helpers';
import { startWorkspaceSpan } from './tracing';
import type { SandboxProcessWaitPayload } from './types';

const MAX_WAIT_SECONDS = 300;

const LEFT_BEHIND_NOTE =
  'The command exited, but a process it started is still running and holding its output open. Call kill_process to stop it.';

const ABORTED_PROCESS_NOTE =
  'Process aborted: the run that started or was waiting on this process was cancelled (by the user or system), so it was killed before it finished.';

/** Kind shared by the suspension that parks a wait and the resume that ends it. */
const PROCESS_WAIT_KIND = 'sandbox-process-exit';

/**
 * What a parked wait tells the host: the identity of the process to watch, and nothing else. No
 * command text, no output, no environment values or secrets.
 */
const processWaitSuspendSchema = z.object({
  kind: z.literal(PROCESS_WAIT_KIND).describe(`Always "${PROCESS_WAIT_KIND}".`),
  pid: z.string().describe('PID of the process whose exit the run is waiting for.'),
});

/**
 * What a host returns to resume. `exitCode` is accepted so a host that watched the process itself
 * can hand it over, but it is advisory: the tool re-reads the process and reports what the process
 * manager sees.
 */
const processWaitResumeSchema = z.object({
  kind: z.literal(PROCESS_WAIT_KIND).describe(`Always "${PROCESS_WAIT_KIND}".`),
  pid: z.string().describe('PID of the process whose exit ended the wait.'),
  exitCode: z.number().optional().describe('Exit code the host observed. Advisory: the tool re-reads the process.'),
});

/**
 * Reads a resume payload that is meant for this tool. Anything that is not shaped like a
 * process-wait resume is ignored, so an unrelated resume reaching this call cannot be answered
 * with a fabricated exit. A payload for a different process is returned so the call can refuse it.
 */
function processWaitResumeOf(value: unknown): SandboxProcessWaitPayload | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const payload = value as Partial<SandboxProcessWaitPayload>;
  if (payload.kind !== PROCESS_WAIT_KIND || typeof payload.pid !== 'string') return undefined;
  return { kind: PROCESS_WAIT_KIND, pid: payload.pid };
}

export const getProcessOutputTool = createTool({
  id: WORKSPACE_TOOLS.SANDBOX.GET_PROCESS_OUTPUT,
  description: `Get the current output (stdout, stderr) and status of a background process by its PID.

Use this after starting a background command with execute_command (background: true) to check if the process is still running and read its output. Pass waitSeconds to wait for it to finish first.`,
  toModelOutput: sandboxToModelOutput,
  outputSchema: z.string(),
  // Declared so a host knows what to answer a parked wait with, and so a malformed resume is
  // rejected while the run is still suspended instead of being handed to the model. A call that
  // never suspends (the default) never sees either schema.
  suspendSchema: processWaitSuspendSchema,
  resumeSchema: processWaitResumeSchema,
  inputSchema: z.object({
    pid: z.string().describe('The process ID returned when the background command was started'),
    tail: z
      .preprocess(coerceNumericString, z.number().int())
      .optional()
      .describe(
        `Number of lines to return, similar to tail -n. Positive or negative returns last N lines from end. Defaults to ${DEFAULT_TAIL_LINES}. Use 0 for no limit.`,
      ),
    waitSeconds: z
      .preprocess(coerceNumericString, z.number().int().min(1).max(MAX_WAIT_SECONDS))
      .optional()
      .describe(
        `Wait up to this many seconds (max ${MAX_WAIT_SECONDS}) for the process to exit before returning. If it is still running when the wait ends, you get the output so far. Omit to return right away.`,
      ),
  }),
  execute: async ({ pid, tail, waitSeconds }, context) => {
    const { workspace, sandbox } = requireSandbox(context);
    await emitWorkspaceMetadata(context, WORKSPACE_TOOLS.SANDBOX.GET_PROCESS_OUTPUT);

    const span = startWorkspaceSpan(context, workspace, {
      category: 'sandbox',
      operation: 'getProcessOutput',
      input: { pid, tail, waitSeconds },
      attributes: { sandboxProvider: sandbox.provider },
    });

    const toolCallId = context?.agent?.toolCallId;

    try {
      if (!sandbox.processes) {
        throw new SandboxFeatureNotSupportedError('processes');
      }

      // Opt-in suspension (`processWait: { mode: 'suspend' }`) parks a wait that runs out with the
      // process still running, so the run resumes on that process's exit instead of spending model
      // steps on more waits. It needs a context that can suspend (a durable agent run); a direct
      // call, or one whose context cannot suspend, keeps the result it has always had.
      const suspendWaits =
        workspace.getToolsConfig()?.[WORKSPACE_TOOLS.SANDBOX.GET_PROCESS_OUTPUT]?.processWait?.mode === 'suspend' &&
        typeof context?.agent?.suspend === 'function';
      const resumePayload = suspendWaits ? processWaitResumeOf(context?.agent?.resumeData) : undefined;
      if (resumePayload && resumePayload.pid !== pid) {
        // A resume that names another process must never be answered with this process's exit.
        span.end({ success: false });
        return `Refused to resume the wait for PID ${pid}: it was resumed for PID ${resumePayload.pid}. Nothing was read.`;
      }

      // A parked wait can be resumed more than once, by more than one host, so the handle is read
      // without releasing it: the authoritative exit stays readable when a duplicate or late resume
      // arrives for the same PID, instead of turning into "no such process".
      const handle = suspendWaits
        ? await sandbox.processes.get(pid, { release: false })
        : await sandbox.processes.get(pid);
      if (!handle) {
        span.end({ success: false });
        return `No background process found with PID ${pid}.${getDynamicSandboxCacheKeyHint(workspace)}`;
      }

      // Emit process info so the UI can display the command
      if (handle.command) {
        await context?.writer?.custom({
          type: 'data-sandbox-command',
          data: { command: handle.command, pid, toolCallId },
        });
      }

      // Wait for the exit, streaming output, for at most `waitSeconds`. A wait that runs out
      // leaves the process running. The run's abortSignal is forwarded, so aborting the run
      // (e.g. a user stop) kills the process, mirroring the spawn-time `abortSignal` convention.
      let result: Awaited<ReturnType<typeof handle.wait>> | undefined;
      let slept = false;
      const waited = waitSeconds !== undefined && handle.exitCode === undefined;
      if (waited) {
        try {
          result = await waitForExit(handle, waitSeconds * 1000, context?.abortSignal, (type, output) => {
            void context?.writer
              ?.custom({ type, data: { output, timestamp: Date.now(), toolCallId }, transient: true })
              .catch(() => {});
          });
        } catch (error) {
          if (!isSandboxAsleepError(error)) throw error;
          slept = true;
        }
      }

      if (result) {
        await context?.writer?.custom({
          type: 'data-sandbox-exit',
          data: {
            exitCode: result.exitCode,
            success: result.success,
            executionTimeMs: result.executionTimeMs,
            toolCallId,
          },
        });
      }

      // wait() can settle when the command exits while a process it left behind
      // still holds its output; the handle then reports no exit code yet.
      const exitCode = handle.exitCode ?? result?.exitCode;
      const running = exitCode === undefined;
      if (!running) markExitSeen(handle);

      // The wait ran out with the process still running: park the run on this process's exit. The
      // host resumes this same run and tool call with this process's identity — never a new
      // process — and the resume re-reads it, so the exit reported here is never a claim by the host.
      if (running && waited && suspendWaits && !resumePayload) {
        span.end({ success: true }, { suspended: true, pid: handle.pid });
        const suspendPayload: SandboxProcessWaitPayload = { kind: PROCESS_WAIT_KIND, pid: handle.pid };
        await context?.agent?.suspend?.(suspendPayload);
        // A suspended tool call returns no output; the resumed call reports the exit.
        return;
      }

      const tokenLimit = workspace.getToolsConfig()?.[WORKSPACE_TOOLS.SANDBOX.GET_PROCESS_OUTPUT]?.maxOutputTokens;
      const stdout = noteDroppedOutput(
        await truncateOutput(handle.stdout, tail, tokenLimit, 'sandwich'),
        handle.stdoutDroppedBytes,
        'stdout',
      );
      const stderr = noteDroppedOutput(
        await truncateOutput(handle.stderr, tail, tokenLimit, 'sandwich'),
        handle.stderrDroppedBytes,
        'stderr',
      );

      const stillRunningNote = slept
        ? `The sandbox went to sleep with this process in it. It's paused, not ended. Call get_process_output again with waitSeconds to wake the sandbox and keep waiting.`
        : running && waited
          ? `Still running after waiting ${formatSeconds(waitSeconds)}.${willNotifyOnExit(handle) ? " You'll be notified when it exits." : ''} Call get_process_output again to keep waiting, or kill_process to stop it.`
          : undefined;

      if (running && !stdout && !stderr) {
        span.end({ success: true }, { exitCode: handle.exitCode });
        return stillRunningNote ? `(no output yet)\n\n${stillRunningNote}` : '(no output yet)';
      }

      const parts: string[] = [];

      // Only label stdout/stderr when both are present
      if (stdout && stderr) {
        parts.push('stdout:', stdout, '', 'stderr:', stderr);
      } else if (stdout) {
        parts.push(stdout);
      } else if (stderr) {
        parts.push('stderr:', stderr);
      }

      if (!running) {
        // The exit code of an aborted process is a provider-specific kill code, so say why it stopped.
        const terminalLines = [
          ...(handle.killedByAbort ? [ABORTED_PROCESS_NOTE] : []),
          ...(handle.exitCode === undefined ? [LEFT_BEHIND_NOTE] : []),
          `Exit code: ${exitCode}`,
        ];
        parts.push(...(parts.length > 0 ? [''] : []), ...terminalLines);
      } else if (stillRunningNote) {
        parts.push('', stillRunningNote);
      }

      span.end({ success: true }, { exitCode });
      return parts.join('\n');
    } catch (err) {
      span.error(err);
      throw err;
    }
  },
});

function formatSeconds(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

type OutputSink = (type: 'data-sandbox-stdout' | 'data-sandbox-stderr', data: string) => void;
type ExitResult = Awaited<ReturnType<ProcessHandle['wait']>>;

interface Reader {
  onOutput: OutputSink;
  resolve: (result: ExitResult) => void;
  reject: (error: unknown) => void;
}

interface ExitWait {
  readers: Set<Reader>;
  abort: AbortController;
}

/**
 * One wait per process, shared by every read of it. A handle keeps a wait's callbacks until the
 * process exits, so a wait per read would leave one more set behind each time a read ran out.
 * Reads join `readers` while they wait and leave when they stop, so nothing is kept per read.
 */
const exitWaits = new WeakMap<ProcessHandle, ExitWait>();

function exitWaitFor(handle: ProcessHandle): ExitWait {
  const existing = exitWaits.get(handle);
  if (existing) return existing;
  const readers = new Set<Reader>();
  const wait: ExitWait = { readers, abort: new AbortController() };
  exitWaits.set(handle, wait);
  const settle = (deliver: (reader: Reader) => void) => {
    if (exitWaits.get(handle) === wait) exitWaits.delete(handle);
    for (const reader of readers) deliver(reader);
    readers.clear();
  };
  handle
    .wait({
      abortSignal: wait.abort.signal,
      onStdout: data => {
        for (const reader of readers) reader.onOutput('data-sandbox-stdout', data);
      },
      onStderr: data => {
        for (const reader of readers) reader.onOutput('data-sandbox-stderr', data);
      },
    })
    .then(
      result => settle(reader => reader.resolve(result)),
      error => settle(reader => reader.reject(error)),
    );
  return wait;
}

/**
 * Wait for a process to exit, for at most `ms`. Returns undefined when the wait ran out
 * first; the process is left running. Aborting `abortSignal` during the wait kills the process.
 */
function waitForExit(
  handle: ProcessHandle,
  ms: number,
  abortSignal: AbortSignal | undefined,
  onOutput: OutputSink,
): Promise<ExitResult | undefined> {
  const { readers, abort } = exitWaitFor(handle);
  return new Promise<ExitResult | undefined>((resolve, reject) => {
    // Forward the run's abort only while this read is waiting, so an abort after the wait ran
    // out leaves the process alone.
    const onAbort = () => abort.abort(abortSignal?.reason);
    watchExit(handle, 1);
    const leave = () => {
      watchExit(handle, -1);
      clearTimeout(timer);
      readers.delete(reader);
      abortSignal?.removeEventListener('abort', onAbort);
    };
    const reader: Reader = {
      onOutput,
      resolve: result => {
        markExitSeen(handle);
        leave();
        resolve(result);
      },
      reject: error => {
        leave();
        reject(error);
      },
    };
    const timer = setTimeout(() => {
      leave();
      resolve(undefined);
    }, ms);
    readers.add(reader);
    if (abortSignal?.aborted) onAbort();
    else abortSignal?.addEventListener('abort', onAbort, { once: true });
  });
}
