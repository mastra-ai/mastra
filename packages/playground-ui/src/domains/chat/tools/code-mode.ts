export interface CodeModeCallError {
  message: string;
  name?: string;
}

/** A nested call as the finished program reports it in `toolCalls`. */
export interface CodeModeToolCall {
  key: string;
  tool: string;
  status: 'success' | 'error' | 'suspended';
  input?: unknown;
  output?: unknown;
  error?: CodeModeCallError;
  /** Absent for a call cut off by a restart or suspend. */
  durationMs?: number;
}

export interface CodeModeResult {
  success: boolean;
  result?: unknown;
  logs?: string[];
  error?: { message: string; name?: string; line?: number };
  /** Only Code Mode implementations that report their nested calls set it; core's does not. */
  toolCalls?: CodeModeToolCall[];
  /** Nested calls left out of `toolCalls` by its size cap. */
  toolCallsOmitted?: number;
}

export interface CodeModeCallStartEvent {
  type: 'code-mode-call';
  key: string;
  tool: string;
  status: 'running';
  input?: unknown;
  startedAt: number;
}

export interface CodeModeCallEndEvent {
  type: 'code-mode-call';
  key: string;
  tool: string;
  status: 'success' | 'error' | 'suspended';
  output?: unknown;
  error?: CodeModeCallError;
  durationMs: number;
}

export interface CodeModeLogEvent {
  type: 'code-mode-log';
  message: string;
}

/** What a running program writes per nested call and log line; arrives as `tool-output` chunks. */
export type CodeModeProgressEvent = CodeModeCallStartEvent | CodeModeCallEndEvent | CodeModeLogEvent;

export type CodeModeCallStatus = 'running' | 'success' | 'error' | 'suspended';

/** One nested call, drawn as one row of the Code Mode card. */
export interface CodeModeCallRow {
  key: string;
  tool: string;
  status: CodeModeCallStatus;
  input?: unknown;
  output?: unknown;
  error?: CodeModeCallError;
  startedAt?: number;
  durationMs?: number;
}

export interface CodeModeCall {
  code: string;
  /** The program's final result, once it has finished. */
  result?: CodeModeResult;
  /**
   * The call's result while the program runs: every `tool-output` chunk so far, which holds at
   * least one progress event. Passed through as is, so it keeps its identity between renders.
   */
  progress?: ReadonlyArray<unknown>;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const END_STATUSES = new Set<unknown>(['success', 'error', 'suspended']);

/** A program's or a nested call's error; a bare string is read as its message. */
export function readCodeModeError(value: unknown): { message: string; name?: string; line?: number } | undefined {
  if (typeof value === 'string') return { message: value };
  if (!isObject(value) || typeof value.message !== 'string') return undefined;
  return {
    message: value.message,
    ...(typeof value.name === 'string' ? { name: value.name } : {}),
    ...(typeof value.line === 'number' ? { line: value.line } : {}),
  };
}

function callError(value: unknown): CodeModeCallError | undefined {
  const error = readCodeModeError(value);
  return error && { message: error.message, ...(error.name !== undefined ? { name: error.name } : {}) };
}

function isProgressEvent(value: unknown): value is CodeModeProgressEvent {
  if (!isObject(value)) return false;
  if (value.type === 'code-mode-log') return typeof value.message === 'string';
  if (value.type !== 'code-mode-call' || typeof value.key !== 'string' || typeof value.tool !== 'string') return false;
  return value.status === 'running' || END_STATUSES.has(value.status);
}

/** The program, when the args are an object whose only key is a string `code`; JSON args are parsed first. */
export function codeModeProgram(args: unknown): string | undefined {
  let parsed: unknown = args;
  if (typeof args === 'string') {
    try {
      parsed = JSON.parse(args);
    } catch {
      return undefined;
    }
  }
  if (!isObject(parsed) || Array.isArray(parsed)) return undefined;
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== 'code') return undefined;
  return typeof parsed.code === 'string' ? parsed.code : undefined;
}

const RESULT_KEYS = ['result', 'logs', 'error', 'toolCalls'] as const;

function isCodeModeResult(value: unknown): value is CodeModeResult {
  return (
    isObject(value) &&
    !Array.isArray(value) &&
    typeof value.success === 'boolean' &&
    RESULT_KEYS.some(key => key in value)
  );
}

/**
 * Detects a Code Mode call by its shape rather than its id, since the id is configurable
 * (`createCodeMode({ id })`, `@mastra/psychoscript`). The shared detection rule:
 * - the args are an object whose only key is a string `code`;
 * - the result is a `CodeModeResult` (boolean `success` plus one of `result`, `logs`, `error`,
 *   `toolCalls`), or, while the program runs, an array (the client appends each `tool-output`
 *   chunk to the result) holding at least one progress event. Other entries are skipped, so one
 *   stray chunk does not drop the card back to the generic one mid-run.
 *
 * A call with no result yet (before the program runs, or suspended and reloaded) also counts:
 * the rule does not cover that state, and the args alone are specific enough there.
 */
export const getCodeModeCall = (args: unknown, result: unknown): CodeModeCall | null => {
  const code = codeModeProgram(args);
  if (code === undefined) return null;

  if (result === undefined || result === null) return { code };
  if (Array.isArray(result)) return result.some(isProgressEvent) ? { code, progress: result } : null;
  if (isCodeModeResult(result)) return { code, result };
  return null;
};

/** Folds progress events into one row per nested call, in the order the calls started, plus the logs so far. */
export function reduceCodeModeProgress(events: ReadonlyArray<unknown>): {
  calls: CodeModeCallRow[];
  logs: string[];
} {
  const rows = new Map<string, CodeModeCallRow>();
  const logs: string[] = [];

  for (const event of events) {
    // Other `tool-output` chunks can share the array; skipping them here filters it only once.
    if (!isProgressEvent(event)) continue;
    if (event.type === 'code-mode-log') {
      logs.push(event.message);
      continue;
    }

    const current = rows.get(event.key);
    if (event.status === 'running') {
      // A late start must not reopen a call that already finished; a suspended one may run again after resume.
      if (current && current.status !== 'running' && current.status !== 'suspended') continue;
      rows.set(event.key, {
        ...current,
        key: event.key,
        tool: event.tool,
        status: 'running',
        input: event.input !== undefined ? event.input : current?.input,
        startedAt: typeof event.startedAt === 'number' ? event.startedAt : current?.startedAt,
        output: undefined,
        error: undefined,
        durationMs: undefined,
      });
      continue;
    }

    rows.set(event.key, {
      key: event.key,
      tool: event.tool,
      input: current?.input,
      startedAt: current?.startedAt,
      status: event.status,
      output: event.output,
      error: callError(event.error),
      durationMs: typeof event.durationMs === 'number' ? event.durationMs : undefined,
    });
  }

  return { calls: [...rows.values()], logs };
}

/** The suspend payload of a Code Mode call paused by a nested `suspend()` (`CodeModeSuspendPayload` in `@mastra/psychoscript`). */
export interface CodeModeSuspension {
  type: 'code-mode-suspended';
  checkpoint: string;
  /** The nested call that suspended. */
  call: { key: string; tool: string };
  /** What the nested tool passed to `suspend()`. */
  suspendPayload?: unknown;
  /** Nested calls made before it, as in the final result. */
  toolCalls?: CodeModeToolCall[];
  toolCallsOmitted?: number;
  /** The nested tool's resume schema (a JSON Schema object); it wins over the suspension record's. */
  resumeSchema?: unknown;
}

/** The suspend payload, when it is a Code Mode suspension. A `call` without a string key reads as key `''`. */
export function getCodeModeSuspension(payload: unknown): CodeModeSuspension | undefined {
  if (!isObject(payload) || payload.type !== 'code-mode-suspended') return undefined;
  const call = payload.call;
  if (!isObject(call) || typeof call.tool !== 'string') return undefined;
  const suspension = payload as unknown as CodeModeSuspension;
  return typeof call.key === 'string' ? suspension : { ...suspension, call: { key: '', tool: call.tool } };
}

/** A nested call the run is parked on for approval: core's approval record names it, not the Code Mode tool. */
export interface CodeModePendingApproval {
  tool: string;
  args?: unknown;
}

/** Core's approval record for a call, as the card receives it. */
export interface CodeModeApprovalRecord {
  toolName: string;
  args?: unknown;
  /** Set by core when the approval names a call other than the suspended tool call (here, a nested one). */
  parentToolName?: unknown;
}

/**
 * The nested call an approval asks about, or nothing when the approval gates the program itself.
 * Core's `parentToolName` says so directly, but only the persisted record (a reloaded page) has
 * it; a live record has only the tool name and args, so an approval whose name or args differ
 * from the call's own `{ code }` is a nested one.
 */
export function nestedApproval(
  approval: CodeModeApprovalRecord | undefined,
  call: { toolName: string; code: string },
): CodeModePendingApproval | undefined {
  if (!approval) return undefined;
  const nested =
    typeof approval.parentToolName === 'string'
      ? true
      : approval.toolName !== call.toolName || codeModeProgram(approval.args) !== call.code;
  return nested ? { tool: approval.toolName, args: approval.args } : undefined;
}

export interface CodeModeCallRows {
  calls: CodeModeCallRow[];
  logs: string[];
  /** Calls the program ran but left out of `toolCalls`. */
  omitted?: number;
}

/** Only a positive whole count of left-out calls is shown. */
const omittedCount = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;

/** `toolCalls` items as rows. An item without a string key is kept under its index; one without a tool or status is dropped. */
function toolCallRows(toolCalls: unknown): CodeModeCallRow[] {
  if (!Array.isArray(toolCalls)) return [];
  return toolCalls.flatMap((call: unknown, index) => {
    if (!isObject(call) || typeof call.tool !== 'string' || !END_STATUSES.has(call.status)) return [];
    return [
      {
        key: typeof call.key === 'string' ? call.key : String(index),
        tool: call.tool,
        status: call.status as CodeModeToolCall['status'],
        input: call.input,
        output: call.output,
        error: callError(call.error),
        durationMs: typeof call.durationMs === 'number' ? call.durationMs : undefined,
      },
    ];
  });
}

/**
 * Rows as the run left them when it suspended: the calls before, then the one that suspended.
 * Progress events, newer than the payload, update them: the ones of this page before the
 * suspension, and those a resumed program writes. Once resumed, the parked call runs again
 * until an event says how it ended.
 */
function suspendedRows(suspension: CodeModeSuspension, live: CodeModeCallRows, resumed: boolean): CodeModeCallRows {
  const calls = toolCallRows(suspension.toolCalls);
  const indexByKey = new Map(calls.map((row, index) => [row.key, index]));
  for (const row of live.calls) {
    const index = indexByKey.get(row.key);
    const stored = index === undefined ? undefined : calls[index];
    const merged = { ...stored, ...row, input: row.input ?? stored?.input };
    if (index === undefined) {
      indexByKey.set(row.key, calls.length);
      calls.push(merged);
    } else {
      calls[index] = merged;
    }
  }

  const { key, tool } = suspension.call;
  const index = indexByKey.get(key);
  const current = index === undefined ? undefined : calls[index];
  const settled = current?.status === 'success' || current?.status === 'error';
  const status = !resumed ? 'suspended' : settled && current ? current.status : 'running';
  // Its input only survives in the progress events, so a reloaded page shows the row without it.
  const row: CodeModeCallRow = { ...current, key, tool, status };
  if (index === undefined) calls.push(row);
  else calls[index] = row;
  return { calls, logs: live.logs, omitted: omittedCount(suspension.toolCallsOmitted) };
}

/** Marks the call waiting for approval as suspended, or adds a row for it when no row shows it (e.g. after a reload). */
function withPendingApproval(rows: CodeModeCallRows, approval: CodeModePendingApproval): CodeModeCallRows {
  const calls = [...rows.calls];
  // Core's approval record carries no call key, so this is a guess by tool name: the latest
  // unfinished row of that tool. Two parallel calls of one tool may mark the wrong one.
  const index = calls.findLastIndex(
    row => row.tool === approval.tool && (row.status === 'running' || row.status === 'suspended'),
  );
  const current = calls[index];
  if (current) {
    calls[index] = { ...current, status: 'suspended', input: current.input ?? approval.args };
  } else {
    // A made-up key: no progress event names this call. Only one approval waits at a time, so it stays unique.
    calls.push({ key: `approval:${approval.tool}`, tool: approval.tool, status: 'suspended', input: approval.args });
  }
  return { ...rows, calls };
}

export interface CodeModeCallRowsInput extends Pick<CodeModeCall, 'result' | 'progress'> {
  /** The call's suspend payload, while it is suspended, or the last one once it resumed. */
  suspendPayload?: unknown;
  /** The call was resumed from `suspendPayload` and runs again. */
  resumed?: boolean;
  pendingApproval?: CodeModePendingApproval;
}

/**
 * The nested-call rows and logs to draw: from the final result once the program has finished;
 * while it is suspended, from its suspend payload (which outlives a reload, unlike progress
 * events) or the approval it waits for; from the progress events while it runs. A finished
 * result without `toolCalls` has no rows.
 */
export function codeModeCallRows({
  result,
  progress,
  suspendPayload,
  resumed = false,
  pendingApproval,
}: CodeModeCallRowsInput): CodeModeCallRows {
  if (result) {
    return {
      calls: toolCallRows(result.toolCalls),
      logs: Array.isArray(result.logs) ? result.logs : [],
      omitted: omittedCount(result.toolCallsOmitted),
    };
  }
  const live = reduceCodeModeProgress(progress ?? []);
  const suspension = getCodeModeSuspension(suspendPayload);
  const rows = suspension ? suspendedRows(suspension, live, resumed) : live;
  return pendingApproval ? withPendingApproval(rows, pendingApproval) : rows;
}

const MAX_SUMMARY_ARGS = 3;
const MAX_SUMMARY_VALUE = 40;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function summarizeValue(value: unknown): string {
  if (typeof value === 'string') return clip(value.replace(/\s+/g, ' '), MAX_SUMMARY_VALUE);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
  if (Array.isArray(value)) return value.length === 0 ? '[]' : '[…]';
  if (isObject(value)) return Object.keys(value).length === 0 ? '{}' : '{…}';
  return '';
}

/** A one-line summary of a nested call's input, e.g. `issueId=COR-1683, limit=5`. */
export function summarizeCodeModeInput(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  // A size-capped input arrives as a truncated string.
  if (!isObject(input) || Array.isArray(input)) return summarizeValue(input) || undefined;

  const entries = Object.entries(input).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return undefined;
  const shown = entries.slice(0, MAX_SUMMARY_ARGS).map(([key, value]) => `${key}=${summarizeValue(value)}`);
  if (entries.length > MAX_SUMMARY_ARGS) shown.push('…');
  return shown.join(', ');
}
