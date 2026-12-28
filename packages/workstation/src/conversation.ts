import { stripVTControlCharacters } from 'node:util';
import type { PlatformThreadChunk } from '@mastra/platform';

export function safeText(value: string): string {
  const withoutOsc = value.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  const kept = [...stripVTControlCharacters(withoutOsc)]
    .filter(char => char === '\n' || char === '\t' || (char >= ' ' && (char < '\x7f' || char > '\x9f')))
    .join('');
  return kept.includes('\t') ? expandTabs(kept) : kept;
}

/**
 * Tabs as spaces, at the terminal's 8-column stops from each line's start. A terminal moves a tab to
 * its next stop, wider than the width math counts it, so a tab left in a line overflows its pane.
 */
function expandTabs(text: string): string {
  return text
    .split('\n')
    .map(line => {
      let out = '';
      let column = 0;
      for (const char of line) {
        if (char === '\t') {
          const pad = 8 - (column % 8);
          out += ' '.repeat(pad);
          column += pad;
        } else {
          out += char;
          column++;
        }
      }
      return out;
    })
    .join('\n');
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

export const SIGN_IN_AGAIN = 'The Platform session is missing or expired; Ctrl+K › Sign in starts a new one.';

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

/** A signal that isn't the user's own message: context the Platform gave the agent, or a note from another agent. */
export interface SignalView {
  /** `state` is context (time, pinned knowledge, the agents in the conversation); `notification` is a message to the agent. */
  kind: 'state' | 'notification' | 'signal';
  tag: string;
  /** Who sent a notification: its author's name, or the agent it came from. */
  from?: string;
  fromAgentId?: string;
}

export interface Entry {
  id: string;
  /** user, assistant, tool, signal or error. */
  role: string;
  text: string;
  /** A sent message the server has not stored yet. */
  pending?: boolean;
  /** Sent from here and not yet echoed by the server: kept when history reloads. */
  local?: boolean;
  tool?: ToolCall;
  signal?: SignalView;
}

export interface Approval {
  id: string;
  name: string;
  args: unknown;
}

export interface Conversation {
  entries: Entry[];
  approvals: Approval[];
  /** The run the thread is working on, per its history or live output; undefined while idle. */
  activeRunId?: string;
  /** The most recent run seen in this thread, kept after it ends so it can be traced. */
  lastRunId?: string;
  /** Runs known to have ended, oldest first: their late or replayed output never shows the thread working again. */
  ended: string[];
  status: string;
  traceId?: string;
  hasMore: boolean;
}

export interface ChunkContext {
  /**
   * The chunk came with the history a subscription opens with. A subscription replays what its
   * PubSub still holds, which can include a run that has no owner any more (its process stopped
   * before it said how it ended): its output still fills in tool results, but it doesn't make the
   * thread look busy. Only the history's own active run is running then.
   */
  replayed?: boolean;
}

const runOutcome: Record<string, string> = {
  success: 'Ready',
  suspended: 'Approval required',
  failed: 'Run failed',
  aborted: 'Stopped',
  interrupted: 'Interrupted',
};

/** Enough ended runs to cover a subscription's retained outcomes. */
const MAX_ENDED = 100;

export const emptyConversation: Conversation = {
  entries: [],
  approvals: [],
  ended: [],
  status: 'Connecting',
  hasMore: false,
};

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

/** A signal as an entry: the user's own messages as theirs, anything else as a signal. */
function signalEntry(
  id: string,
  category: unknown,
  tag: unknown,
  text: string,
  author: unknown,
  attributes: unknown,
): Entry {
  if (category === 'user' || tag === 'user') return { id, role: 'user', text };
  const name = isRecord(author) && typeof author.name === 'string' ? safeText(author.name) : undefined;
  const fromAgentId =
    isRecord(attributes) && typeof attributes.fromAgentId === 'string' ? attributes.fromAgentId : undefined;
  return {
    id,
    role: 'signal',
    text,
    signal: {
      kind: category === 'state' ? 'state' : category === 'notification' ? 'notification' : 'signal',
      tag: safeText(typeof tag === 'string' && tag ? tag : String(category ?? 'signal')),
      ...(name ? { from: name } : {}),
      ...(fromAgentId ? { fromAgentId } : {}),
    },
  };
}

/** A stored message as entries: an assistant message's text parts and each of its tool calls. */
function historyEntries(message: { id: string; role: string; type?: string; content: unknown }): Entry[] {
  const content = message.content;
  if (message.role === 'signal') {
    const signal = isRecord(content) && isRecord(content.metadata) ? content.metadata.signal : undefined;
    const meta = isRecord(signal) ? signal : {};
    return [
      signalEntry(
        message.id,
        meta.type ?? message.type,
        meta.tagName ?? message.type,
        messageText(content),
        meta.author,
        meta.attributes,
      ),
    ];
  }
  const role = message.role;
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

/** Whether `runId` is the run this view follows: the active one, or the last one while idle. */
function follows(state: Conversation, runId: string): boolean {
  return runId === state.activeRunId || (!state.activeRunId && runId === state.lastRunId);
}

/** `runId` ended with `status`: the thread is idle again if that was the run it followed. */
function ended(state: Conversation, runId: string | undefined, status: string): Conversation {
  if (!runId) return state;
  const list = state.ended.includes(runId) ? state.ended : [...state.ended, runId].slice(-MAX_ENDED);
  if (!follows(state, runId)) return { ...state, ended: list };
  return { ...state, ended: list, activeRunId: undefined, lastRunId: runId, status, approvals: [] };
}

/**
 * Output from `runId` arrived: the thread is working on it, unless that run already ended or the
 * output is replayed from a run the history doesn't call active.
 */
function working(state: Conversation, runId: string | undefined, context: ChunkContext): Conversation {
  if (!runId) return state;
  if (runId === state.activeRunId)
    return state.status === 'Running' || state.approvals.length ? state : { ...state, status: 'Running' };
  if (context.replayed || state.ended.includes(runId)) return state;
  // A new run: the one before it can't still hold the thread.
  return { ...state, activeRunId: runId, lastRunId: runId, status: 'Running', approvals: [] };
}

function runIdOf(chunk: PlatformThreadChunk): string | undefined {
  return 'runId' in chunk && typeof chunk.runId === 'string' && chunk.runId ? chunk.runId : undefined;
}

export function accumulate(state: Conversation, chunk: PlatformThreadChunk, context: ChunkContext = {}): Conversation {
  const runId = runIdOf(chunk);
  // Output of a run that isn't the active one, replayed on subscribing: tool rows are safe to fill
  // in (they're keyed by call), but its text may already be stored, so it isn't added twice.
  const stale = Boolean(context.replayed) && runId !== state.activeRunId;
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
  if (chunk.type === 'data-signal') {
    if (!isRecord(chunk.data) || typeof chunk.data.id !== 'string') return state;
    const { id, type, tagName, contents, author, attributes } = chunk.data;
    const entry = signalEntry(id, type, tagName, messageText(contents), author, attributes);
    return working({ ...state, entries: upsert(state.entries, entry) }, runId, context);
  }
  if (chunk.type === 'thread-history') {
    const entries = chunk.payload.messages.reduce<Entry[]>(
      (list, message) => historyEntries(message).reduce(upsert, list),
      [],
    );
    // Messages sent from here that the server hasn't stored yet stay at the end.
    const stored = new Set(
      chunk.payload.messages.flatMap(message => {
        const metadata = isRecord(message.content) ? message.content.metadata : undefined;
        return [
          message.id,
          ...(isRecord(metadata) && typeof metadata.clientMessageId === 'string' ? [metadata.clientMessageId] : []),
        ];
      }),
    );
    const unsent = state.entries.filter(entry => entry.local && !stored.has(entry.id));
    const activeRunId = chunk.payload.activeRunId ?? undefined;
    return {
      ...state,
      entries: [...entries, ...unsent],
      // A run that ended keeps nothing pending; the active one's approvals are recovered again.
      approvals: activeRunId ? state.approvals : [],
      activeRunId,
      lastRunId: activeRunId ?? state.lastRunId,
      status: activeRunId ? (state.approvals.length ? 'Approval required' : 'Running') : 'Ready',
      hasMore: chunk.payload.hasMore,
    };
  }
  if (chunk.type === 'thread-run-status') {
    if (chunk.payload.status !== 'suspended')
      return ended(state, chunk.runId, runOutcome[chunk.payload.status] ?? chunk.payload.status);
    // A suspended run still holds the thread and resumes under the same id.
    return follows(state, chunk.runId) ? { ...state, status: runOutcome.suspended! } : state;
  }
  if (chunk.type === 'start') {
    const next = working(state, runId, context);
    return next.activeRunId === runId && chunk.traceId ? { ...next, traceId: chunk.traceId } : next;
  }
  if (chunk.type === 'text-delta') {
    if (stale) return state;
    const id = `${chunk.runId}:${chunk.payload.id}`;
    const entry = state.entries.find(item => item.id === id);
    const text = safeText(chunk.payload.text);
    return working(
      {
        ...state,
        entries: entry
          ? state.entries.map(item => (item.id === id ? { ...item, text: item.text + text } : item))
          : [...state.entries, { id, role: 'assistant', text }],
      },
      runId,
      context,
    );
  }
  if (chunk.type === 'tool-call-approval') {
    const next = updateTool(state, chunk.payload.toolCallId, chunk.payload.toolName, { args: chunk.payload.args });
    if (stale || (runId && state.ended.includes(runId))) return next;
    return {
      ...next,
      ...(runId ? { activeRunId: runId, lastRunId: runId } : {}),
      status: 'Approval required',
      approvals: [
        ...state.approvals.filter(item => item.id !== chunk.payload.toolCallId),
        { id: chunk.payload.toolCallId, name: chunk.payload.toolName, args: chunk.payload.args },
      ],
    };
  }
  if (chunk.type === 'tool-call-resumed') {
    const approvals = state.approvals.filter(item => item.id !== chunk.payload.toolCallId);
    const next = { ...state, approvals };
    // Resuming the last approval sets the run going again.
    return working(
      approvals.length || next.status !== 'Approval required' ? next : { ...next, status: 'Running' },
      runId,
      context,
    );
  }
  if (chunk.type === 'tool-call')
    return working(
      updateTool(state, chunk.payload.toolCallId, chunk.payload.toolName, { args: chunk.payload.args }),
      runId,
      context,
    );
  if (chunk.type === 'tool-result')
    return working(
      updateTool(state, chunk.payload.toolCallId, chunk.payload.toolName, {
        state: chunk.payload.isError ? 'error' : 'done',
        output: toolOutput(chunk.payload.result),
      }),
      runId,
      context,
    );
  if (chunk.type === 'tool-error')
    return working(
      updateTool(state, chunk.payload.toolCallId, chunk.payload.toolName, {
        state: 'error',
        output: describeError(chunk.payload.error),
      }),
      runId,
      context,
    );
  if (chunk.type === 'tool-output-denied')
    return {
      ...updateTool(state, chunk.payload.toolCallId, chunk.payload.toolName, { state: 'error', output: 'Declined' }),
      approvals: state.approvals.filter(item => item.id !== chunk.payload.toolCallId),
    };
  // The stream's end: the run's outcome follows, but a server that doesn't send outcomes still ends here.
  // A run waiting on an approval finishes its stream too, and isn't over.
  if (chunk.type === 'finish') return state.approvals.length ? state : ended(state, runId, 'Ready');
  if (chunk.type === 'abort') return ended(state, runId, 'Stopped');
  if (chunk.type === 'error') {
    if (stale) return ended(state, runId, 'Run failed');
    const message = describeError(chunk.payload.error);
    return ended(
      {
        ...state,
        entries: [...state.entries, { id: `error:${runId}:${state.entries.length}`, role: 'error', text: message }],
      },
      runId ?? state.activeRunId,
      'Run failed',
    );
  }
  // Steps, reasoning and the run's other output still say it's working.
  return working(state, runId, context);
}
