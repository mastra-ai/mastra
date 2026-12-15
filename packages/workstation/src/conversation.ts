import { stripVTControlCharacters } from 'node:util';
import type { PlatformThreadChunk } from '@mastra/platform';

export function safeText(value: string): string {
  const withoutOsc = value.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  return [...stripVTControlCharacters(withoutOsc)]
    .filter(char => char === '\n' || char === '\t' || (char >= ' ' && (char < '\x7f' || char > '\x9f')))
    .join('');
}

/** A secret-looking query parameter, such as `?token=…` or an OAuth `&code=…`. */
const secretParameter =
  /([?&;][^=&;\s#]*(?:token|key|secret|signature|sig|password|auth|code|credential)[^=&;\s#]*=)[^&;\s#]+/gi;

/** A secret-looking assignment written out in text, such as `API_KEY=…` in a log line. */
const secretAssignment =
  /((?:^|[\s"'(,])[^=&;\s#"'(,]*(?:token|key|secret|password|auth|credential)[^=&;\s#"'(,]*=)[^&;\s#"',)]+/gi;

/** Removes URL credentials, secret-looking assignments and query values, and bearer tokens before text is displayed. */
export function redactText(value: string): string {
  return value
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi, '$1[redacted]@')
    .replace(secretParameter, '$1[redacted]')
    .replace(secretAssignment, '$1[redacted]')
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]+/gi, '$1 [redacted]');
}

export function describeError(error: unknown): string {
  const message =
    serverMessage(error) ??
    (error instanceof Error
      ? error.message
      : isRecord(error) && typeof error.message === 'string'
        ? error.message
        : String(error));
  const text = safeText(redactText(message));
  // A 401 means the credential itself was refused: retrying can't help, signing in again can.
  return statusOf(error) === 401 ? `${text} · ${SIGN_IN_AGAIN}` : text;
}

/**
 * What the server said, from a client error's parsed body, in place of the client's
 * "HTTP error! status: 400 - {…}" wrapper. Errors that already word their message are left as they are.
 */
function serverMessage(error: unknown): string | undefined {
  if (!(error instanceof Error) || !error.message.startsWith('HTTP error! status:')) return undefined;
  const body = (error as { body?: unknown }).body;
  if (!isRecord(body)) return undefined;
  const said = typeof body.error === 'string' ? body.error : body.message;
  const status = statusOf(error);
  return typeof said === 'string' && said.trim() ? `${said}${status ? ` (${status})` : ''}` : undefined;
}

/** The HTTP status of a failed request, also when it is the cause of a later failure. */
export function statusOf(error: unknown): number | undefined {
  for (let current = error, depth = 0; isRecord(current) && depth < 5; current = current.cause, depth++)
    if (typeof current.status === 'number') return current.status;
  return undefined;
}

export const SIGN_IN_AGAIN =
  'The Platform session is missing or expired. Run mastra auth login, then restart mastra workstation.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function messageText(content: unknown): string {
  if (typeof content === 'string') return safeText(content);
  if (Array.isArray(content)) return content.map(messageText).filter(Boolean).join('\n');
  if (!isRecord(content)) return '';
  if (typeof content.text === 'string') return safeText(content.text);
  if (content.type === 'data-user-message' && isRecord(content.data)) return messageText(content.data.contents);
  if (Array.isArray(content.parts))
    return content.parts
      .map(part => {
        if (!isRecord(part)) return '';
        if (part.type === 'data-user-message' && isRecord(part.data)) return messageText(part.data.contents);
        if (part.type === 'text' && typeof part.text === 'string') return safeText(part.text);
        if (part.type === 'tool-invocation' && isRecord(part.toolInvocation)) {
          return `[tool: ${safeText(String(part.toolInvocation.toolName))}]`;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  return typeof content.content === 'string' ? safeText(content.content) : '';
}

export interface ToolCall {
  name: string;
  /** Raw arguments from the model; sanitized when displayed. */
  args: unknown;
  state: 'running' | 'done' | 'error';
  output?: string;
}

export interface Entry {
  id: string;
  /** user, assistant, tool or error. */
  role: string;
  text: string;
  /** A sent message the server has not stored yet. */
  pending?: boolean;
  tool?: ToolCall;
}

export interface Approval {
  id: string;
  name: string;
  args: unknown;
}

export interface Conversation {
  entries: Entry[];
  approvals: Approval[];
  activeRunId?: string;
  /** The most recent run seen in this thread, kept after it ends so it can be traced. */
  lastRunId?: string;
  status: string;
  traceId?: string;
  hasMore: boolean;
}

const runOutcome: Record<string, string> = {
  success: 'Ready',
  suspended: 'Approval required',
  failed: 'Run failed',
  aborted: 'Stopped',
  interrupted: 'Interrupted',
};

export const emptyConversation: Conversation = { entries: [], approvals: [], status: 'Connecting', hasMore: false };

/** Tool results are arbitrary values: strings show as-is, anything else as indented JSON. */
export function toolOutput(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, undefined, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Replaces an entry with the same id in place, or appends it. */
function upsert(entries: Entry[], entry: Entry): Entry[] {
  const index = entries.findIndex(item => item.id === entry.id);
  return index < 0 ? [...entries, entry] : entries.map((item, i) => (i === index ? entry : item));
}

function updateTool(state: Conversation, toolCallId: string, name: string, change: Partial<ToolCall>): Conversation {
  const id = `tool:${toolCallId}`;
  const previous = state.entries.find(item => item.id === id)?.tool;
  const tool: ToolCall = { name, args: undefined, state: 'running', ...previous, ...change };
  return { ...state, entries: upsert(state.entries, { id, role: 'tool', text: '', tool }) };
}

/** A stored message as entries: an assistant message's text parts and each of its tool calls. */
function historyEntries(message: { id: string; role: string; type?: string; content: unknown }): Entry[] {
  // Sends are stored as user-typed signals; show them as the user's own messages.
  const role = message.role === 'signal' && message.type === 'user' ? 'user' : message.role;
  const content = message.content;
  if (role !== 'assistant' || !isRecord(content) || !Array.isArray(content.parts))
    return [{ id: message.id, role, text: messageText(content) }];
  const entries: Entry[] = [];
  let text: string[] = [];
  const flush = () => {
    if (!text.length) return;
    entries.push({ id: entries.length ? `${message.id}:${entries.length}` : message.id, role, text: text.join('\n') });
    text = [];
  };
  for (const part of content.parts) {
    if (!isRecord(part)) continue;
    if (part.type === 'text' && typeof part.text === 'string') text.push(safeText(part.text));
    else if (part.type === 'tool-invocation' && isRecord(part.toolInvocation)) {
      const call = part.toolInvocation;
      flush();
      const done = call.state === 'result';
      // Stored failures carry errorText; a declined approval is stored as output-denied.
      const failed = call.state === 'output-error' || call.state === 'output-denied';
      entries.push({
        id: `tool:${String(call.toolCallId)}`,
        role: 'tool',
        text: '',
        tool: {
          name: String(call.toolName ?? 'tool'),
          args: call.args,
          state: done ? 'done' : failed ? 'error' : 'running',
          output: done
            ? toolOutput(call.result)
            : call.state === 'output-denied'
              ? 'Declined'
              : failed
                ? describeError(call.errorText ?? 'Tool failed')
                : undefined,
        },
      });
    }
  }
  flush();
  return entries;
}

export function accumulate(state: Conversation, chunk: PlatformThreadChunk): Conversation {
  if (chunk.type === 'data-user-message' || chunk.type === 'data-user-message-pending') {
    if (!isRecord(chunk.data) || typeof chunk.data.id !== 'string') return state;
    const { id, contents, metadata } = chunk.data;
    const clientId = isRecord(metadata) ? metadata.clientMessageId : undefined;
    const entry: Entry = {
      id,
      role: 'user',
      text: messageText(contents),
      ...(chunk.type === 'data-user-message-pending' ? { pending: true } : {}),
    };
    const existing = state.entries.findIndex(item => item.id === id || item.id === clientId);
    return {
      ...state,
      entries:
        existing < 0
          ? [...state.entries, entry]
          : state.entries.map((item, index) => (index === existing ? entry : item)),
    };
  }
  if (chunk.type === 'data-user-message-cancelled' && isRecord(chunk.data)) {
    const id = chunk.data.id;
    return { ...state, entries: state.entries.filter(item => item.id !== id) };
  }
  if (chunk.type === 'thread-history') {
    return {
      ...emptyConversation,
      entries: chunk.payload.messages.reduce<Entry[]>(
        (entries, message) => historyEntries(message).reduce(upsert, entries),
        [],
      ),
      activeRunId: chunk.payload.activeRunId ?? undefined,
      lastRunId: chunk.payload.activeRunId ?? undefined,
      status: chunk.payload.activeRunId ? 'Running' : 'Ready',
      hasMore: chunk.payload.hasMore,
    };
  }
  if (chunk.type === 'thread-run-status') {
    const label = runOutcome[chunk.payload.status] ?? chunk.payload.status;
    if (state.activeRunId && state.activeRunId !== chunk.runId) return state;
    return {
      ...state,
      activeRunId: undefined,
      status: label,
      approvals: chunk.payload.status === 'suspended' ? state.approvals : [],
    };
  }
  if (chunk.type === 'start')
    return { ...state, activeRunId: chunk.runId, lastRunId: chunk.runId, traceId: chunk.traceId, status: 'Running' };
  if (chunk.type === 'text-delta') {
    const id = `${chunk.runId}:${chunk.payload.id}`;
    const entry = state.entries.find(item => item.id === id);
    const text = safeText(chunk.payload.text);
    return {
      ...state,
      activeRunId: chunk.runId,
      status: 'Running',
      entries: entry
        ? state.entries.map(item => (item.id === id ? { ...item, text: item.text + text } : item))
        : [...state.entries, { id, role: 'assistant', text }],
    };
  }
  if (chunk.type === 'tool-call-approval')
    return {
      ...updateTool(state, chunk.payload.toolCallId, chunk.payload.toolName, { args: chunk.payload.args }),
      status: 'Approval required',
      approvals: [
        ...state.approvals.filter(item => item.id !== chunk.payload.toolCallId),
        { id: chunk.payload.toolCallId, name: chunk.payload.toolName, args: chunk.payload.args },
      ],
    };
  if (chunk.type === 'tool-call-resumed')
    return {
      ...state,
      approvals: state.approvals.filter(item => item.id !== chunk.payload.toolCallId),
      status: 'Running',
    };
  if (chunk.type === 'tool-call')
    return updateTool(state, chunk.payload.toolCallId, chunk.payload.toolName, { args: chunk.payload.args });
  if (chunk.type === 'tool-result')
    return updateTool(state, chunk.payload.toolCallId, chunk.payload.toolName, {
      state: chunk.payload.isError ? 'error' : 'done',
      output: toolOutput(chunk.payload.result),
    });
  if (chunk.type === 'tool-error')
    return updateTool(state, chunk.payload.toolCallId, chunk.payload.toolName, {
      state: 'error',
      output: describeError(chunk.payload.error),
    });
  if (chunk.type === 'tool-output-denied')
    return {
      ...updateTool(state, chunk.payload.toolCallId, chunk.payload.toolName, { state: 'error', output: 'Declined' }),
      approvals: state.approvals.filter(item => item.id !== chunk.payload.toolCallId),
    };
  if (chunk.type === 'error') {
    const message = describeError(chunk.payload.error);
    return {
      ...state,
      status: 'Run failed',
      activeRunId: undefined,
      entries: [...state.entries, { id: `error:${chunk.runId}:${state.entries.length}`, role: 'error', text: message }],
    };
  }
  return state;
}
