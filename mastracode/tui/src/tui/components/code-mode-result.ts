/**
 * Detection and formatting for Code Mode tool results (`{ code }` in, `{ success, result, logs, error, toolCalls }` out).
 * The tool id is configurable, so calls are recognized by the shape of their args and result, never by name.
 */

export type CodeModeCallStatus = 'success' | 'error' | 'suspended';

export interface CodeModeNestedCall {
  key: string;
  tool: string;
  status: CodeModeCallStatus;
  input?: unknown;
  output?: unknown;
  error?: { message: string; name?: string };
  durationMs?: number;
  /** A suspended call that waits for the user to approve it. */
  awaitingApproval?: boolean;
}

export interface CodeModeResult {
  success: boolean;
  result?: unknown;
  logs: string[];
  error?: { message: string; name?: string; line?: number };
  /** Absent for Code Mode implementations that do not report nested calls. */
  toolCalls?: CodeModeNestedCall[];
  /** Nested calls left out of `toolCalls` by its size cap. */
  toolCallsOmitted?: number;
}

/** CSI, OSC, and DCS/SOS/PM/APC sequences, and other two-byte ESC sequences. */
const TERMINAL_SEQUENCE_RE =
  /\x1b\[[\x20-\x3f]*[\x40-\x7e]?|\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?|\x9b[\x20-\x3f]*[\x40-\x7e]?|\x1b[\x20-\x7e]?/g;

/**
 * Values inside the result were JSON-escaped when the result was sanitized for display, so parsing
 * brings escape sequences back. Everything shown from a parsed result goes through this first.
 */
export function toSingleLine(text: string): string {
  return text
    .replace(TERMINAL_SEQUENCE_RE, '')
    .replace(/[\t\n\r\v\f]/g, ' ')
    .replace(/[\x00-\x08\x0e-\x1f\x7f-\x9f]/g, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The program of Code Mode input: an object whose only key is `code`, holding a string (the
 * contract's detection rule). Args can arrive as their JSON text; that is parsed first.
 */
export function getCodeModeProgram(args: unknown): string | undefined {
  let value = args;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!isRecord(value) || typeof value.code !== 'string' || Object.keys(value).length !== 1) return undefined;
  return value.code;
}

export function isCodeModeArgs(args: unknown): boolean {
  return getCodeModeProgram(args) !== undefined;
}

const RESULT_FIELDS = ['result', 'logs', 'error', 'toolCalls'] as const;

function parseError(value: unknown): CodeModeResult['error'] {
  if (typeof value === 'string') return { message: value };
  if (!isRecord(value) || typeof value.message !== 'string') return undefined;
  return {
    message: value.message,
    name: typeof value.name === 'string' ? value.name : undefined,
    line: typeof value.line === 'number' ? value.line : undefined,
  };
}

function parseStatus(value: unknown): CodeModeCallStatus | undefined {
  return value === 'success' || value === 'error' || value === 'suspended' ? value : undefined;
}

function parseNestedCall(value: unknown, index: number): CodeModeNestedCall | undefined {
  if (!isRecord(value) || typeof value.tool !== 'string') return undefined;
  const status = parseStatus(value.status);
  if (!status) return undefined;
  const error = parseError(value.error);
  return {
    key: typeof value.key === 'string' ? value.key : String(index),
    tool: value.tool,
    status,
    input: value.input,
    output: value.output,
    error: error ? { message: error.message, name: error.name } : undefined,
    durationMs:
      typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) ? value.durationMs : undefined,
  };
}

/** Returns the Code Mode result when `args` and the result text have its shape, otherwise `undefined`. */
export function parseCodeModeResult(args: unknown, resultText: string): CodeModeResult | undefined {
  if (!isCodeModeArgs(args)) return undefined;
  const trimmed = resultText.trim();
  if (!trimmed.startsWith('{')) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  // A boolean `success` alone is too common (e.g. `{ success: true, message }`) to claim another tool's output.
  if (!isRecord(parsed) || typeof parsed.success !== 'boolean') return undefined;
  if (!RESULT_FIELDS.some(field => field in parsed)) return undefined;

  const logs = Array.isArray(parsed.logs) ? parsed.logs.map(log => (typeof log === 'string' ? log : String(log))) : [];
  const toolCalls = Array.isArray(parsed.toolCalls) ? parseNestedCalls(parsed.toolCalls) : undefined;

  return {
    success: parsed.success,
    result: parsed.result,
    logs,
    error: parseError(parsed.error),
    toolCalls,
    toolCallsOmitted: parseOmitted(parsed.toolCallsOmitted),
  };
}

function parseOmitted(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function parseNestedCalls(value: unknown): CodeModeNestedCall[] {
  return Array.isArray(value) ? value.flatMap((call, index) => parseNestedCall(call, index) ?? []) : [];
}

/**
 * What a Code Mode call is waiting on while it is paused: a nested `suspend()` (with the calls
 * that finished before it), or a nested tool's approval.
 */
export type CodeModePause =
  | {
      kind: 'suspended';
      call: { key: string; tool: string };
      toolCalls: CodeModeNestedCall[];
      toolCallsOmitted?: number;
    }
  | { kind: 'approval'; toolName: string; args: unknown };

/**
 * Whether an approval raised under a Code Mode call's id is for a nested tool rather than for the call
 * itself. Core's `parentToolName` (stored with history approvals) settles it. The live
 * `tool_approval_required` event carries no parent, so fall back to comparing with the call: a
 * different tool name, or args that are not the call's own `{ code }`, mean a nested tool. This
 * misreads only a nested call of a tool with the same name and the exact same `{ code }` args.
 */
export function isNestedApproval(
  call: { toolName: string; args: unknown },
  approval: { toolName: string; args: unknown; parentToolName?: string },
): boolean {
  if (approval.parentToolName !== undefined) return true;
  if (approval.toolName !== call.toolName) return true;
  const approvalCode = getCodeModeProgram(approval.args);
  return approvalCode === undefined || approvalCode !== getCodeModeProgram(call.args);
}

/** Reads the suspend payload the package writes for a nested `suspend()`, `undefined` for any other payload. */
export function parseCodeModeSuspension(payload: unknown): Extract<CodeModePause, { kind: 'suspended' }> | undefined {
  if (!isRecord(payload) || payload.type !== 'code-mode-suspended') return undefined;
  const call = payload.call;
  if (!isRecord(call) || typeof call.tool !== 'string') return undefined;
  return {
    kind: 'suspended',
    call: { key: typeof call.key === 'string' ? call.key : '', tool: call.tool },
    toolCalls: parseNestedCalls(payload.toolCalls),
    toolCallsOmitted: parseOmitted(payload.toolCallsOmitted),
  };
}

/** Rows for a paused call: finished calls, then the one it waits on (unless already listed). */
export function getPausedCodeModeView(pause: CodeModePause): CodeModeResult {
  if (pause.kind === 'approval') {
    return {
      success: true,
      logs: [],
      toolCalls: [{ key: '', tool: pause.toolName, status: 'suspended', input: pause.args, awaitingApproval: true }],
    };
  }
  const listed = pause.call.key !== '' && pause.toolCalls.some(call => call.key === pause.call.key);
  return {
    success: true,
    logs: [],
    toolCalls: listed
      ? pause.toolCalls
      : [...pause.toolCalls, { key: pause.call.key, tool: pause.call.tool, status: 'suspended' }],
    toolCallsOmitted: pause.toolCallsOmitted,
  };
}

function formatScalar(value: unknown, maxLength: number): string {
  if (Array.isArray(value)) return `[${value.length}]`;
  if (typeof value === 'object' && value !== null) return '{…}';
  const text = toSingleLine(value === null ? 'null' : String(value));
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/** `[issueId=COR-1683, limit=5]`, or `""` when the call had no input. */
export function formatNestedCallArgs(input: unknown, maxLength = 60): string {
  if (input === undefined) return '';
  if (!isRecord(input)) return `[${formatScalar(input, maxLength)}]`;

  const parts: string[] = [];
  let length = 0;
  const entries = Object.entries(input).filter(([, value]) => value !== undefined);
  for (const [key, value] of entries) {
    const part = `${toSingleLine(key)}=${formatScalar(value, 30)}`;
    if (parts.length > 0 && length + part.length + 2 > maxLength) {
      parts.push('…');
      break;
    }
    parts.push(part);
    length += part.length + 2;
  }
  return parts.length > 0 ? `[${parts.join(', ')}]` : '';
}

export function formatCallDuration(ms: number | undefined): string {
  if (ms === undefined || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`;
}

function stringify(value: unknown, indent?: number): string {
  try {
    return JSON.stringify(value, null, indent) ?? String(value);
  } catch {
    return String(value);
  }
}

/** One line for the program's return value, e.g. `{"count":3}`. */
export function formatCompactValue(value: unknown, maxLength = 120): string {
  const text = toSingleLine(typeof value === 'string' ? value : stringify(value));
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/** The return value as readable lines for the expanded view. */
export function formatExpandedValue(value: unknown): string[] {
  const text = typeof value === 'string' ? value : stringify(value, 2);
  return text.split('\n').map(toSingleLine);
}

export function formatCodeModeError(error: NonNullable<CodeModeResult['error']>): string {
  const name = error.name && !error.message.startsWith(`${error.name}:`) ? `${error.name}: ` : '';
  const line = error.line !== undefined ? ` (line ${error.line})` : '';
  return toSingleLine(`${name}${error.message}${line}`);
}

/** Program lines without the leading and trailing blank lines models often add. */
export function getProgramLines(code: string): string[] {
  const lines = code.replace(/\r\n/g, '\n').split('\n');
  while (lines.length > 0 && !lines[0]!.trim()) lines.shift();
  while (lines.length > 0 && !lines[lines.length - 1]!.trim()) lines.pop();
  return lines;
}
