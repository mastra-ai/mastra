import { RequestContext } from '@mastra/core/request-context';
import { isValidationError, MASTRA_TOOL_MARKER } from '@mastra/core/tools';
import type { MastraToolInvocationOptions, ToolExecutionContext } from '@mastra/core/tools';
import { makeCoreTool } from '@mastra/core/utils';
import { Host } from 'psychoscript';
import type { Json, Run } from 'psychoscript';
import {
  beforeApprovalRejection,
  hasFunctionPolicy,
  nestedCallNeedsApproval,
  rejectionMessage,
  validateNestedInput,
} from './approval';
import type { ApprovalTool } from './approval';
import { describeTool, searchCatalog, suggestNames, toolPath } from './catalog';
import type { CatalogEntry } from './catalog';
import {
  capJsonString,
  capValue,
  createLogCollector,
  createSemaphore,
  jsonBytes,
  safeStringify,
  TRUNCATION_MARKER,
  utf8Length,
} from './limits';
import type { LogState } from './limits';
import type { Settings } from './settings';
import { PsychoscriptLimitError } from './types';
import type { CodeModeCallError, CodeModeProgressEvent, CodeModeToolCall } from './types';

type ExecutableTool = ApprovalTool & {
  execute?: (args: unknown, options: MastraToolInvocationOptions) => Promise<unknown>;
  toModelOutput?: (output: unknown) => unknown;
};

type OutputWriter = (chunk: unknown, options?: { messageId?: string }) => Promise<void>;

/**
 * Fields of the outer call's context this package reads. Some are present at runtime but not on the
 * public `ToolExecutionContext` type (`runId`, `memory`, `agent.outputWriter`).
 */
export type OuterContext = Partial<ToolExecutionContext> & {
  runId?: string;
  memory?: unknown;
  mastra?: ToolExecutionContext['mastra'] & { getLogger?: () => { warn?: Function; error?: Function } | undefined };
  agent?: ToolExecutionContext['agent'] & { outputWriter?: OutputWriter };
};

type RowStatus = 'running' | CodeModeToolCall['status'];

interface Row {
  key: string;
  tool: string;
  status: RowStatus;
  input?: unknown;
  output?: unknown;
  error?: CodeModeCallError;
  startedAt: number;
  durationMs?: number;
  /**
   * Set for tools with `toModelOutput`: what the model may see of the output (capped), or `null`
   * when that could not be computed. Used wherever a row can reach the model.
   */
  modelOutput?: unknown;
}

export interface CheckpointCounts {
  completed: number;
  mutations: number;
}

/**
 * Whether a call to this tool may change something outside the program. Only an MCP
 * `readOnlyHint: true` or `idempotentHint: true` annotation says it doesn't; a missing annotation
 * counts as mutating, as the MCP spec defaults. Checks the converted tool and the raw one: both
 * carry `mcp.annotations`.
 */
function mayMutate(...tools: unknown[]): boolean {
  for (const tool of tools) {
    const annotations = (tool as { mcp?: { annotations?: Record<string, unknown> } } | undefined)?.mcp?.annotations;
    if (annotations?.readOnlyHint === true || annotations?.idempotentHint === true) return false;
  }
  return true;
}

/** Largest approval input sent to the approver, in JSON bytes; a larger one fails the call. */
const MAX_APPROVAL_ARGS_BYTES = 256_000;

/** A nested call that needs `execute` to suspend: for approval, or because the nested tool suspended. */
export interface PendingSuspension {
  kind: 'approval' | 'suspend';
  key: string;
  /** The nested tool the program called. */
  tool: string;
  /** For approval: the tool and input the approver sees (a sub-agent's own tool, when it asked). */
  approval?: { toolName: string; args: unknown };
  /** What the nested tool passed to `suspend()`. */
  payload?: unknown;
  resumeSchema?: unknown;
  /** A sub-agent's suspended run, to continue once the approval comes back. */
  delegatedRunId?: string;
}

/**
 * Everything about a run that must survive a suspend, kept in psychoscript's run metadata so it is
 * saved with the snapshot.
 */
interface SessionState {
  v: 1;
  callCount: number;
  rows: Row[];
  logs: LogState;
  /** Calls whose approval was granted by resuming the run. */
  approved: string[];
  /** Resume data for nested calls that suspended, by call key. */
  resumeData: Record<string, unknown>;
  /** What each suspended nested call passed to `suspend()`, by call key. */
  suspendPayloads: Record<string, unknown>;
  /** Sub-agent runs a nested call suspended, by call key. */
  delegatedRunIds: Record<string, string>;
  /**
   * The run had a function-form `requireToolApproval` when the program started, so a resume that
   * can't read it fails closed (see `nestedCallNeedsApproval`).
   */
  functionPolicy?: boolean;
  /**
   * The tools the program could call when it started. A resumed `execute` is rebuilt without the
   * step's `activeTools`, so a resume keeps to these.
   */
  tools?: string[];
  /** The suspension the run is parked on, set only in a suspension checkpoint. */
  pending?: PendingSuspension;
}

type CallOutcome =
  | { kind: 'ok'; value: unknown }
  | { kind: 'error'; error: unknown }
  | { kind: 'suspend'; request: PendingSuspension };

interface InFlight {
  promise: Promise<CallOutcome>;
  settled: boolean;
  /** Set when the run ended or parked without this call: its late outcome is ignored. */
  cancelled: boolean;
  abort: () => void;
}

function isSessionState(value: unknown): value is SessionState {
  return typeof value === 'object' && value !== null && (value as { v?: unknown }).v === 1;
}

/** An error with its message cut to the marker, for a row too large to keep in full. */
function bareError(error: CodeModeCallError): CodeModeCallError {
  return { ...(error.name ? { name: error.name } : {}), message: TRUNCATION_MARKER };
}

function errorOf(error: unknown): CodeModeCallError {
  if (error instanceof Error) {
    return error.name && error.name !== 'Error'
      ? { message: error.message, name: error.name }
      : { message: error.message };
  }
  return { message: typeof error === 'string' ? error : (safeStringify(error) ?? String(error)) };
}

/**
 * The approver sees the full input the call will run with, never a truncated prefix. An input too
 * large to show fails the call instead of asking.
 */
function assertApprovalArgsSize(toolName: string, args: unknown): void {
  const size = jsonBytes(args);
  if (size > MAX_APPROVAL_ARGS_BYTES) {
    throw new Error(
      `Tool "${toolName}" requires approval, but its input is ${size} bytes, too large to show for approval ` +
        `(limit ${MAX_APPROVAL_ARGS_BYTES}). Call it with a smaller input.`,
    );
  }
}

function formatLogArg(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  return safeStringify(value) ?? String(value);
}

/** Rejects when `signal` aborts; psychoscript aborts a call's signal when it suspends or ends the run. */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

class ToolOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

/**
 * What the program receives from a nested call: what the model would see had it called the tool
 * directly. A tool's `toModelOutput` may leave data out of the model's view, and the program's
 * return value reaches the model, so it applies here too. `json` and `text` results are unwrapped
 * to their value; error results are thrown.
 */
async function programValue(tool: ExecutableTool, output: unknown): Promise<unknown> {
  if (typeof tool.toModelOutput !== 'function') return output;
  const mapped = await tool.toModelOutput(output);
  if (!mapped || typeof mapped !== 'object' || !('type' in mapped)) return mapped;
  const { type, value } = mapped as { type: unknown; value?: unknown };
  if (type === 'error-text' || type === 'error-json') {
    throw new ToolOutputError(typeof value === 'string' ? value : (safeStringify(value) ?? 'Tool error'));
  }
  return type === 'json' || type === 'text' || type === 'content' ? value : mapped;
}

/**
 * One execution of `execute`: the program's host globals, its nested calls, logs and progress
 * events. A periodic checkpoint suspends and resumes the program in place, so the session (and the
 * nested calls it has in flight) lives on across it; a resume in a new process restores it from the
 * run metadata.
 */
export function createSession({
  entries: available,
  settings,
  ctx,
  abortSignal,
  canSuspend,
  onLimit,
  resumeData,
  approvalGranted,
}: {
  entries: CatalogEntry[];
  settings: Settings;
  ctx: OuterContext;
  /** Aborts every nested call. */
  abortSignal: AbortSignal;
  /** Whether a nested call may suspend `execute`: only inside an agent run, which can resume it. */
  canSuspend: boolean;
  /** Called once when a limit fails the whole program. */
  onLimit: () => void;
  /** The outer call's resume data, for the nested call the run was suspended on. */
  resumeData: unknown;
  /** Whether the approval the restored run is parked on was granted (see `runProgram`). */
  approvalGranted: boolean;
}) {
  // Narrowed on resume to the tools the program started with (see `restore`).
  let entries = available;
  let byName = new Map(entries.map(entry => [entry.name, entry]));
  let names = entries.map(entry => entry.name);
  const semaphore = createSemaphore(settings.maxConcurrentCalls, abortSignal);
  const executables = new Map<string, ExecutableTool>();
  const inFlight = new Map<string, InFlight>();
  const suspensionRequests: PendingSuspension[] = [];

  let state: SessionState = {
    v: 1,
    callCount: 0,
    rows: [],
    logs: { lines: [], truncated: false },
    approved: [],
    resumeData: {},
    suspendPayloads: {},
    delegatedRunIds: {},
    // A resumed run replaces these with what its first execution saw.
    ...(hasFunctionPolicy(ctx) ? { functionPolicy: true } : {}),
    tools: names,
  };
  let rowsByKey = new Map<string, Row>();
  let logs = createLogCollector(settings);
  let run: Run | undefined;
  const sinceCheckpoint: CheckpointCounts = { completed: 0, mutations: 0 };
  let limitError: PsychoscriptLimitError | undefined;
  let events: Promise<void> = Promise.resolve();
  let wake: { promise: Promise<void>; resolve: () => void } | undefined;

  const notify = () => {
    wake?.resolve();
    wake = undefined;
  };

  const emit = (event: CodeModeProgressEvent) => {
    const writer = ctx.writer;
    if (!writer) return;
    // Chained so a call's end never overtakes its start; a failing writer must not fail the program.
    events = events.then(() => writer.write(event)).catch(() => {});
  };

  const emitStart = (row: Row) =>
    emit({
      type: 'code-mode-call',
      key: row.key,
      tool: row.tool,
      status: 'running',
      ...(row.input !== undefined ? { input: row.input } : {}),
      startedAt: row.startedAt,
    });

  const emitEnd = (row: Row) => {
    if (row.status === 'running') return;
    emit({
      type: 'code-mode-call',
      key: row.key,
      tool: row.tool,
      status: row.status,
      ...(row.output !== undefined ? { output: row.output } : {}),
      ...(row.error ? { error: row.error } : {}),
      durationMs: row.durationMs ?? 0,
    });
  };

  const trip = (error: PsychoscriptLimitError) => {
    if (!limitError) {
      limitError = error;
      onLimit();
    }
    return limitError;
  };

  const startRow = (key: string, tool: string, input: unknown) => {
    let row = rowsByKey.get(key);
    if (row) {
      // A call that was in flight or suspended at a checkpoint starts again on resume.
      Object.assign(row, { status: 'running', startedAt: Date.now(), output: undefined, error: undefined });
      delete row.durationMs;
    } else {
      const capped = capValue(input, settings.maxEventValueBytes);
      row = { key, tool, status: 'running', startedAt: Date.now(), ...(capped !== undefined ? { input: capped } : {}) };
      state.rows.push(row);
      rowsByKey.set(key, row);
    }
    emitStart(row);
  };

  const finishRow = (
    key: string,
    status: CodeModeToolCall['status'],
    outcome: { output?: unknown; outputJson?: string; error?: CodeModeCallError },
  ) => {
    const row = rowsByKey.get(key);
    // Already ended: the program finished, or the run suspended, before this call did.
    if (!row || row.status !== 'running') return;
    row.status = status;
    row.durationMs = Date.now() - row.startedAt;
    const output =
      outcome.output === undefined
        ? undefined
        : capValue(outcome.output, settings.maxEventValueBytes, outcome.outputJson);
    if (output !== undefined) row.output = output;
    // `error.message` is required, so an error whose message doesn't fit at all is left out.
    const message = outcome.error && capJsonString(outcome.error.message, settings.maxEventValueBytes);
    if (outcome.error && message !== undefined) row.error = { ...outcome.error, message };
    emitEnd(row);
  };

  /** Mastra tools become converted tools, so every call takes the same `execute(args, options)` path. */
  const executableFor = (entry: CatalogEntry): ExecutableTool => {
    let executable = executables.get(entry.name);
    if (!executable) {
      const tool = entry.tool as ExecutableTool & object;
      type ToolOptions = Parameters<typeof makeCoreTool>[1];
      executable =
        MASTRA_TOOL_MARKER in tool
          ? (makeCoreTool(tool as Parameters<typeof makeCoreTool>[0], {
              name: entry.name,
              runId: ctx.runId,
              threadId: ctx.agent?.threadId,
              resourceId: ctx.agent?.resourceId,
              mastra: ctx.mastra as ToolOptions['mastra'],
              memory: ctx.memory as ToolOptions['memory'],
              agentId: ctx.agent?.agentId,
              requestContext: ctx.requestContext ?? new RequestContext(),
              workspace: ctx.workspace,
              requireApproval: (tool as { requireApproval?: ToolOptions['requireApproval'] }).requireApproval,
            }) as ExecutableTool)
          : tool;
      executables.set(entry.name, executable);
    }
    return executable;
  };

  const runNested = async (
    entry: CatalogEntry,
    tool: ExecutableTool,
    input: unknown,
    key: string,
    signal: AbortSignal,
    onSuspend: (payload: unknown, options: Record<string, unknown> | undefined) => void,
  ) => {
    if (!tool.execute) throw new Error(`Tool "${entry.name}" can't run on the server.`);
    const parentWriter = ctx.agent?.outputWriter;
    const hasResumeData = Object.prototype.hasOwnProperty.call(state.resumeData, key);
    const delegatedRunId = state.delegatedRunIds[key];
    const options: MastraToolInvocationOptions = {
      // `key` is `<outer tool call id>:<n>`: the program's run id is the outer call's id.
      toolCallId: key,
      messages: ctx.agent?.messages ?? [],
      getMessages: ctx.agent?.getMessages as MastraToolInvocationOptions['getMessages'],
      abortSignal: signal,
      requestContext: ctx.requestContext,
      workspace: ctx.workspace,
      actor: ctx.actor,
      mcp: ctx.mcp,
      tracingContext: ctx.tracingContext,
      flushMessages: ctx.agent?.flushMessages,
      // A nested tool's own `tool-output` arrives under an id no client knows; the call's progress
      // events stand in for it. Other chunks (custom data parts) pass through.
      outputWriter: parentWriter
        ? async (chunk, writeOptions) => {
            const value = chunk as { type?: string; payload?: { toolCallId?: string } };
            if (value?.type === 'tool-output' && value.payload?.toolCallId === key) return;
            await parentWriter(chunk, writeOptions);
          }
        : undefined,
      // Like core's own suspend, this records the request and resolves; the tool then returns, and
      // the call is parked instead of finished.
      suspend: async (payload: unknown, suspendOptions?: Record<string, unknown>) => {
        onSuspend(payload, suspendOptions);
      },
      ...(hasResumeData ? { resumeData: state.resumeData[key], suspendPayload: state.suspendPayloads[key] } : {}),
      ...(delegatedRunId ? { suspendedToolRunId: delegatedRunId } : {}),
    };
    const result = await tool.execute(input, options);
    if (isValidationError(result)) throw new Error(result.message);
    return result;
  };

  /** A nested `suspend()` call, as the suspension `execute` asks for. */
  const suspensionFrom = (
    entry: CatalogEntry,
    key: string,
    input: unknown,
    payload: unknown,
    options: Record<string, unknown> | undefined,
  ): PendingSuspension => {
    const delegatedRunId = typeof options?.runId === 'string' ? options.runId : undefined;
    const innerApproval = options?.requireToolApproval;
    if (innerApproval) {
      // A sub-agent asked for approval of one of its own tools: show that tool's approval.
      const inner = typeof innerApproval === 'object' ? (innerApproval as { toolName?: unknown; args?: unknown }) : {};
      return {
        kind: 'approval',
        key,
        tool: entry.name,
        approval: {
          toolName: typeof inner.toolName === 'string' ? inner.toolName : entry.name,
          args: inner.args !== undefined ? inner.args : input,
        },
        payload,
        ...(delegatedRunId ? { delegatedRunId } : {}),
      };
    }
    return {
      kind: 'suspend',
      key,
      tool: entry.name,
      payload,
      resumeSchema: options?.resumeSchema,
      ...(delegatedRunId ? { delegatedRunId } : {}),
    };
  };

  const launch = (key: string, entry: CatalogEntry, input: unknown): InFlight => {
    const nested = new AbortController();
    const signal = AbortSignal.any([abortSignal, nested.signal]);
    const record: InFlight = {
      promise: undefined as never,
      settled: false,
      cancelled: false,
      abort: () => nested.abort(),
    };

    const attempt = async (): Promise<CallOutcome> => {
      try {
        return await semaphore.run(async (): Promise<CallOutcome> => {
          // Waiting for a permit can outlast the call: the run ended or parked, or the call was cancelled.
          if (signal.aborted) throw signal.reason;
          startRow(key, entry.name, input);
          const tool = executableFor(entry);
          if (!state.approved.includes(key)) {
            // Validated once: the approval check, the hook and the approver all see the input as
            // the tool's schema parses it. `execute` still gets the program's input and parses it
            // itself, so a transforming schema isn't applied twice.
            const validation = validateNestedInput(tool, input);
            if ('error' in validation) throw new ToolOutputError(rejectionMessage(entry.name, validation.error));
            const parsed = validation.data;
            if (
              await nestedCallNeedsApproval(tool, entry.name, parsed, ctx, {
                hadFunctionPolicy: state.functionPolicy === true,
              })
            ) {
              const rejection = await beforeApprovalRejection(tool, entry.name, parsed, key, ctx);
              if (rejection) throw new ToolOutputError(rejectionMessage(entry.name, rejection.output));
              if (!canSuspend) {
                throw new Error(
                  `Tool "${entry.name}" requires approval, which a program can only request when an agent runs it. Call it directly.`,
                );
              }
              assertApprovalArgsSize(entry.name, parsed);
              return {
                kind: 'suspend',
                request: { kind: 'approval', key, tool: entry.name, approval: { toolName: entry.name, args: parsed } },
              };
            }
          }

          // The approval checks above are async: the run may have ended or parked meanwhile.
          if (signal.aborted) throw signal.reason;
          let requested: PendingSuspension | undefined;
          const output = await runNested(entry, tool, input, key, signal, (payload, options) => {
            requested = suspensionFrom(entry, key, input, payload, options);
          });
          if (requested) {
            if (!canSuspend) {
              throw new Error(
                `Tool "${entry.name}" suspended, which a program can only do when an agent runs it. Call it directly.`,
              );
            }
            const pending = requested as PendingSuspension;
            if (pending.approval) assertApprovalArgsSize(pending.approval.toolName, pending.approval.args);
            return { kind: 'suspend', request: pending };
          }
          const json = safeStringify(output);
          if (settings.maxResultBytes !== undefined && json !== undefined) {
            const size = utf8Length(json);
            if (size > settings.maxResultBytes) {
              throw trip(
                new PsychoscriptLimitError(
                  'maxResultBytes',
                  settings.maxResultBytes,
                  `tool "${entry.name}" returned ${size} bytes`,
                ),
              );
            }
          }
          // The row keeps the tool's own output, as a direct call's stored result does; the program
          // gets what the model would. The call succeeded even if that conversion fails.
          finishRow(key, 'success', { output, outputJson: json });
          if (typeof tool.toModelOutput !== 'function') return { kind: 'ok', value: output };
          const row = rowsByKey.get(key);
          if (row) row.modelOutput = null;
          const value = await programValue(tool, output);
          if (row) row.modelOutput = capValue(value, settings.maxEventValueBytes) ?? null;
          return { kind: 'ok', value };
        });
      } catch (error) {
        return { kind: 'error', error };
      }
    };

    record.promise = attempt().then(outcome => {
      record.settled = true;
      // Cancelled because the run ended or parked: the row ends with the reason the run ended, not
      // with the error the abort caused inside the tool.
      if (record.cancelled) return outcome;
      if (outcome.kind === 'suspend') {
        state.suspendPayloads[key] = outcome.request.payload;
        if (outcome.request.delegatedRunId) state.delegatedRunIds[key] = outcome.request.delegatedRunId;
        suspensionRequests.push(outcome.request);
      } else {
        if (outcome.kind === 'ok') {
          delete state.resumeData[key];
          delete state.suspendPayloads[key];
          delete state.delegatedRunIds[key];
        } else {
          finishRow(key, 'error', { error: errorOf(outcome.error) });
        }
        sinceCheckpoint.completed += 1;
        // A failed call may still have changed something, so it counts as well.
        if (mayMutate(executables.get(entry.name), entry.tool)) sinceCheckpoint.mutations += 1;
      }
      notify();
      return outcome;
    });
    inFlight.set(key, record);
    return record;
  };

  const callTool = (entry: CatalogEntry) =>
    Host.durableFn({
      // Runs once per call, never on resume: the call is counted and started here, and its tool and
      // input are kept in the snapshot so a resumed run can start it again if it was still running.
      start: ([input], call) => {
        if (abortSignal.aborted) throw Host.fail('AbortError', 'The program was stopped.');
        state.callCount += 1;
        if (state.callCount > settings.maxCalls) {
          const error = trip(
            new PsychoscriptLimitError(
              'maxCalls',
              settings.maxCalls,
              `the program tried to start call ${state.callCount}`,
            ),
          );
          throw Host.fail(error.name, error.message);
        }
        launch(call.key, entry, input);
        const data: Record<string, Json> = { tool: entry.name };
        if (input !== undefined) data.input = input as Json;
        return data;
      },
      wait: async (saved, call) => {
        const data = saved as { tool: string; input?: unknown };
        let record = inFlight.get(call.key);
        if (!record) {
          // Resumed: the call was running or suspended when the checkpoint was taken.
          const resumed = byName.get(data.tool);
          if (!resumed) throw Host.fail('ToolError', `Tool "${data.tool}" is no longer available.`);
          record = launch(call.key, resumed, data.input);
        }
        const outcome = await Promise.race([record.promise, untilAborted(call.signal)]);
        if (outcome.kind === 'suspend') return untilAborted(call.signal);
        inFlight.delete(call.key);
        if (outcome.kind === 'ok') return outcome.value;
        const { message, name } = errorOf(outcome.error);
        throw Host.fail(name ?? 'ToolError', message);
      },
      // The run ended without this call's result: stop the work.
      cancel: (_data, call) => {
        const record = inFlight.get(call.key);
        if (!record) return;
        record.cancelled = true;
        record.abort();
      },
    });

  const consoleFn = (level: 'log' | 'info' | 'debug' | 'warn' | 'error') =>
    Host.fn(args => {
      if (logs.full) return undefined;
      const text = args.map(formatLogArg).join(' ');
      const line = level === 'warn' || level === 'error' ? `[${level}] ${text}` : text;
      if (logs.push(line)) {
        // An event needs its message; when not even `""` fits the budget, only the result keeps the line.
        const message = capJsonString(line, settings.maxEventValueBytes);
        if (message !== undefined) emit({ type: 'code-mode-log', message });
      }
      return undefined;
    });

  const callFns = new Map<string, ReturnType<typeof callTool>>();

  const globals: Record<string, unknown> = {
    tools: Host.namespace({
      keys: path => (path.length === 0 ? names : []),
      resolve: path => {
        const name = path[0];
        const entry = path.length === 1 && name !== undefined ? byName.get(name) : undefined;
        if (!entry) {
          const shown = path.length === 1 && name !== undefined ? toolPath(name) : `tools.${path.join('.')}`;
          const suggestions = suggestNames(entries, path.join('.')).map(toolPath);
          const hint = suggestions.length > 0 ? ` Did you mean ${suggestions.join(', ')}?` : '';
          return Host.missing(`${shown} is not a tool.${hint} Use search(query) to find tools.`, suggestions);
        }
        let fn = callFns.get(entry.name);
        if (!fn) {
          fn = callTool(entry);
          callFns.set(entry.name, fn);
        }
        return fn;
      },
    }),
    describe: Host.fn(([name]) => {
      if (typeof name !== 'string') throw Host.fail('TypeError', 'describe(name) takes a tool name string.');
      const entry = byName.get(name);
      if (!entry) {
        const suggestions = suggestNames(entries, name);
        const hint = suggestions.length > 0 ? ` Did you mean ${suggestions.map(s => `"${s}"`).join(', ')}?` : '';
        throw Host.fail('NotFound', `No tool named "${name}".${hint} Use search(query) to find tools.`, suggestions);
      }
      return describeTool(entry);
    }),
    search: Host.fn(([query, limit]) => {
      const max = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 50) : 10;
      return searchCatalog(entries, typeof query === 'string' ? query : '', max);
    }),
    console: {
      log: consoleFn('log'),
      info: consoleFn('info'),
      debug: consoleFn('debug'),
      warn: consoleFn('warn'),
      error: consoleFn('error'),
    },
  };

  /** Rebuilds the session from a resumed run's metadata, once per execution. */
  const restore = (saved: SessionState) => {
    state = structuredClone(saved);
    state.delegatedRunIds ??= {};
    if (hasFunctionPolicy(ctx)) state.functionPolicy = true;
    if (state.tools) {
      const allowed = new Set(state.tools);
      entries = entries.filter(entry => allowed.has(entry.name));
      byName = new Map(entries.map(entry => [entry.name, entry]));
      names = entries.map(entry => entry.name);
    }
    rowsByKey = new Map(state.rows.map(row => [row.key, row]));
    logs = createLogCollector(settings, state.logs);
    const pending = state.pending;
    delete state.pending;
    if (pending?.kind === 'approval' && approvalGranted) {
      if (!state.approved.includes(pending.key)) state.approved.push(pending.key);
      // A sub-agent's own approval travels to it as the resume data core would have passed.
      if (pending.delegatedRunId) state.resumeData[pending.key] = { approved: true };
    } else if (pending?.kind === 'suspend' && resumeData !== undefined) {
      state.resumeData[pending.key] = resumeData;
    }
    // A new stream (resume, recovery) has none of the earlier progress; replay the finished rows.
    for (const row of state.rows) {
      if (row.status === 'running' || row.status === 'suspended') continue;
      emitStart(row);
      emitEnd(row);
    }
  };

  /**
   * Keeps the rows stored in the run metadata within `maxToolCallsBytes`, as the final `toolCalls`
   * would be. Rows past the budget, running ones included, lose their input and output, then their
   * error message. Rows themselves stay: a running call's row is where its result lands. A resumed
   * call restarts from the input psychoscript saved, not from its row.
   */
  const capStoredRows = () => {
    let bytes = 2;
    for (const row of state.rows) {
      const size = jsonBytes(row) + 1;
      if (bytes + size <= settings.maxToolCallsBytes) {
        bytes += size;
        continue;
      }
      delete row.input;
      delete row.output;
      delete row.modelOutput;
      if (row.error && bytes + jsonBytes(row) + 1 > settings.maxToolCallsBytes) row.error = bareError(row.error);
      bytes += jsonBytes(row) + 1;
    }
  };

  return {
    /** The run's host globals; psychoscript calls this when a run starts and on every resume. */
    attach(current: Run): Record<string, unknown> {
      if (!run && isSessionState(current.metadata)) restore(current.metadata);
      run = current;
      return globals;
    },

    /** Copies the session into the run metadata, so the next snapshot carries it. */
    syncMetadata(pending?: PendingSuspension) {
      if (!run) return;
      capStoredRows();
      state.logs = logs.state();
      run.metadata = JSON.parse(JSON.stringify(pending ? { ...state, pending } : state));
    },

    get limitError() {
      return limitError;
    },

    /** Calls finished since the last checkpoint, and how many of them may have mutated something. */
    pendingSinceCheckpoint(): CheckpointCounts {
      return { ...sinceCheckpoint };
    },

    /**
     * The calls a checkpoint covered, as counted right before its snapshot. Calls that finished
     * while it was being taken stay pending, so they get one follow-up checkpoint together.
     */
    checkpointTaken(covered: CheckpointCounts) {
      sinceCheckpoint.completed = Math.max(0, sinceCheckpoint.completed - covered.completed);
      sinceCheckpoint.mutations = Math.max(0, sinceCheckpoint.mutations - covered.mutations);
    },

    /** Resolves the next time a call finishes or asks to suspend. One pending promise at most. */
    wake(): Promise<void> {
      if (!wake) {
        let resolve!: () => void;
        const promise = new Promise<void>(r => (resolve = r));
        wake = { promise, resolve };
      }
      return wake.promise;
    },

    /** The first suspension a nested call asked for, if any. */
    suspensionRequest(): PendingSuspension | undefined {
      return suspensionRequests[0];
    },

    /**
     * Waits until no nested call is running other than the ones parked on a suspension, so their
     * results are in the snapshot instead of being run again on resume. Calls the program starts
     * meanwhile are waited for too. Gives up after `maxWaitMs` or when `stop` settles; calls still
     * running then are left to run again on resume.
     */
    async settleRunning(stop: Promise<unknown>, maxWaitMs: number) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<true>(resolve => (timer = setTimeout(() => resolve(true), maxWaitMs)));
      try {
        for (;;) {
          const running = [...inFlight.values()].filter(record => !record.settled).map(record => record.promise);
          if (running.length === 0) return;
          const stopped = await Promise.race([
            Promise.allSettled(running).then(() => false),
            stop.then(() => true),
            deadline,
          ]);
          if (stopped) return;
          // Let the program take the results, and maybe start more calls, before looking again.
          await new Promise(resolve => setImmediate(resolve));
        }
      } finally {
        clearTimeout(timer);
      }
    },

    /** Marks every call parked on a suspension as suspended and tells the client. */
    markSuspended() {
      for (const request of suspensionRequests) {
        const row = rowsByKey.get(request.key);
        if (!row || row.status !== 'running') continue;
        row.status = 'suspended';
        row.durationMs = Date.now() - row.startedAt;
        emitEnd(row);
      }
    },

    /** Ends calls the program left running, so every row the client saw start also ends. */
    endPending(error: CodeModeCallError) {
      for (const row of state.rows) {
        if (row.status !== 'running' && row.status !== 'suspended') continue;
        row.status = 'error';
        row.durationMs = Date.now() - row.startedAt;
        row.error = error;
        emitEnd(row);
      }
    },

    /** Stops nested work still running; its late outcomes no longer change any row. */
    abortInFlight() {
      for (const record of inFlight.values()) {
        if (record.settled) continue;
        record.cancelled = true;
        record.abort();
      }
    },

    logs: () => logs.logs(),
    flush: () => events,

    /**
     * `toolCalls` within `maxToolCallsBytes`, in start order, and how many calls were left out. A
     * row that doesn't fit loses its input and output, then its error message, before it is left
     * out. `modelFacing` rows can reach the model (the suspend payload): a tool's `toModelOutput`
     * applies to them, as it does to the program.
     */
    toolCalls({ modelFacing = false }: { modelFacing?: boolean } = {}): {
      toolCalls: CodeModeToolCall[];
      omitted: number;
    } {
      const kept: CodeModeToolCall[] = [];
      let bytes = 2;
      let omitted = 0;
      for (const row of state.rows) {
        if (row.status === 'running') continue;
        const { startedAt: _startedAt, status, modelOutput, output, ...rest } = row;
        const shown = modelFacing && modelOutput !== undefined ? (modelOutput ?? undefined) : output;
        const full: CodeModeToolCall = { ...rest, status, ...(shown !== undefined ? { output: shown } : {}) };
        const { input: _input, output: _output, ...bare } = full;
        const minimal = bare.error ? { ...bare, error: bareError(bare.error) } : bare;
        const candidate = [full, bare, minimal].find(item => bytes + jsonBytes(item) + 1 <= settings.maxToolCallsBytes);
        if (!candidate) {
          omitted += 1;
          continue;
        }
        bytes += jsonBytes(candidate) + 1;
        kept.push(candidate);
      }
      return { toolCalls: kept, omitted };
    },
  };
}

export type Session = ReturnType<typeof createSession>;
