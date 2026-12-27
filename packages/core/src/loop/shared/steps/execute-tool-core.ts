import { inToolExecution } from '../../../agent/tool-execution-context';
import type { IMastraLogger } from '../../../logger';
import { ensureSerializable } from '../../../utils/safe-stringify';
import { TOOL_ABORT_GRACE_MS } from '../tool-abort-grace';

export type ExecuteToolOutcome =
  /** Execution completed. `result` is the serializable value engines should
   * persist; `rawResult` is the live return value for consumers that need
   * pre-serialization side channels (e.g. the durable engine's in-step
   * `toModelOutput` mapping, which reads symbols the JSON round-trip strips). */
  | { status: 'success'; result: unknown; rawResult: unknown }
  /** Cancellation won the execution wait, even if the tool never settles.
   * Engines leave the call incomplete rather than publishing a result. */
  | { status: 'aborted' }
  /** Execution threw. Engines own error serialization (their persisted error
   * shapes differ), so the raw error is returned. */
  | { status: 'error'; error: unknown };

/**
 * Shared synchronous tool execution behavior: run the tool,
 * make the result serialization-safe, fire the `onOutput` lifecycle hook, and
 * classify failures. Both engines' tool-call steps call this after their
 * approval/background ladders have fallen through to direct execution.
 *
 * Unified behaviors (each previously shipped on one engine only):
 * - `onOutput` receives `abortSignal`: previously main-only; tools
 *   observing cancellation in their output hook now work on both engines.
 * - Abort-aware failure classification: previously main-only. A
 *   throw while the request is aborted must not be recorded as an error
 *   result — that would fake-complete the call (its `result` becomes the
 *   abort message) and read as success on resume. Key off the abort signal,
 *   not the error type: CoreToolBuilder wraps the AbortError in a
 *   TOOL_EXECUTION_FAILED MastraError, so isAbortError(error) wouldn't match.
 * - `ensureSerializable` (previously main-only) is a fast-path guard: it
 *   returns the same reference unless the value has cycles/BigInts, so the
 *   durable engine's raw-result consumers are unaffected in the common case
 *   while cyclic results no longer break workflow-state serialization.
 * - FGA authorization denials are re-thrown, never serialized as recoverable
 *   tool errors for the LLM to retry (both engines already agreed).
 *
 * `acquireExecution` is an engine hook (deliberate, not drift): the durable
 * engine brackets live execution with `markRunActive` so run-activity
 * tracking spans the tool call; the main loop has no such bookkeeping.
 */
export async function executeToolCall(deps: {
  tool: {
    execute: (args: any, options: any) => Promise<unknown> | unknown;
    onOutput?: (params: {
      toolCallId: string;
      toolName: string;
      output: unknown;
      abortSignal?: AbortSignal;
    }) => Promise<void> | void;
  };
  args: unknown;
  toolOptions: unknown;
  stepOwner?: object;
  toolCallId: string;
  toolName: string;
  abortSignal?: AbortSignal;
  /** Eager attempts are cancelled immediately by their coordinator after the run's grace window. */
  settleSignal?: AbortSignal;
  /** Engine wrapper around live execution (e.g. durable's `markRunActive`); returns a release fn. */
  acquireExecution?: () => () => void;
  /**
   * Engine hook (main loop only): eager tool dispatch may need to hand the
   * call back to the ordinary foreach after the tool body has run (e.g. the
   * tool requested suspension and swallowed the bailout). Called once after
   * `execute` returns (`error` undefined) and once at the top of the failure
   * path with the thrown error; throwing from it propagates out of
   * `executeToolCall` instead of being classified as a tool outcome.
   */
  assertNotBailedOut?: (error?: unknown) => void;
  /**
   * Called once the tool body itself has settled, or right away if it never started. Cancellation can return
   * before that (the tool ignored the abort past its grace), so step accounting that must span the tool's real
   * execution settles here instead of when this function returns.
   */
  onToolSettled?: () => void;
  logger?: IMastraLogger;
}): Promise<ExecuteToolOutcome> {
  const { tool, toolCallId, toolName, abortSignal, logger } = deps;
  const execute = () => tool.execute(deps.args, deps.toolOptions);
  const invoke = () => (deps.stepOwner ? inToolExecution(deps.stepOwner, execute) : Promise.resolve(execute()));
  const aborted = Symbol('tool execution aborted');
  let executionError: unknown;
  let execution: Promise<unknown> | undefined;

  try {
    return await runTool();
  } finally {
    if (deps.onToolSettled) {
      if (execution) void execution.then(deps.onToolSettled, deps.onToolSettled);
      else deps.onToolSettled();
    }
  }

  async function runTool(): Promise<ExecuteToolOutcome> {
    try {
      const release = deps.acquireExecution?.();
      const settleSignal = deps.settleSignal ?? abortSignal;
      let onAbort: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let rawResult: unknown;
      try {
        rawResult = settleSignal
          ? await new Promise<unknown>((resolve, reject) => {
              onAbort = () => {
                if (deps.settleSignal) queueMicrotask(() => reject(aborted));
                else timer = setTimeout(() => reject(aborted), TOOL_ABORT_GRACE_MS);
              };
              settleSignal.addEventListener('abort', onAbort, { once: true });
              if (settleSignal.aborted) {
                onAbort();
              }
              // Consume abandoned rejections even after the grace window expires.
              execution = invoke();
              execution.then(resolve, error => {
                executionError = error;
                reject(error);
              });
            })
          : await (execution = invoke());
      } finally {
        if (onAbort) settleSignal?.removeEventListener('abort', onAbort);
        if (timer) clearTimeout(timer);
        release?.();
      }
      deps.assertNotBailedOut?.();
      // Both engines' mapping steps read `result === undefined` as "not executed /
      // awaiting a client result", so a tool that ran and returned nothing must be
      // recorded as `null` or the loop stops and drops the call from history.
      const serialized = ensureSerializable(rawResult);
      const result = serialized === undefined ? null : serialized;

      if ('onOutput' in tool && typeof tool.onOutput === 'function') {
        try {
          await tool.onOutput({ toolCallId, toolName, output: result, abortSignal });
        } catch (hookError) {
          logger?.error?.('Error calling onOutput', hookError);
        }
      }

      return { status: 'success', result, rawResult };
    } catch (error) {
      // Keep control-flow errors already available when cancellation settles;
      // failures arriving after this point remain abandoned and handled.
      if (error === aborted && executionError !== undefined) error = executionError;
      // Re-throw FGA authorization errors instead of swallowing them — an
      // authorization denial must fail the run, not be serialized as a
      // recoverable tool error for the LLM to retry.
      if (error instanceof Error && error.name === 'FGADeniedError') {
        throw error;
      }
      deps.assertNotBailedOut?.(error);
      if (abortSignal?.aborted) {
        // Log the discarded error for observability (control flow unchanged).
        logger?.debug?.('Tool execution interrupted by request abort; leaving the tool call incomplete', {
          toolName,
          toolCallId,
          error: error instanceof Error ? error.message : String(error),
        });
        return { status: 'aborted' };
      }
      return { status: 'error', error };
    }
  }
}
