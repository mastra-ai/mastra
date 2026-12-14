import { stripVTControlCharacters } from 'node:util';
import type { PlatformThreadChunk } from '@mastra/platform';

export function safeText(value: string): string {
  const withoutOsc = value.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  return [...stripVTControlCharacters(withoutOsc)]
    .filter(char => char === '\n' || char === '\t' || (char >= ' ' && (char < '\x7f' || char > '\x9f')))
    .join('');
}

const secretParameter =
  /([?&;][^=&;\s#]*(?:token|key|secret|signature|sig|password|auth|code|credential)[^=&;\s#]*=)[^&;\s#]+/gi;

/** Removes URL credentials, secret-looking query values and bearer tokens before text is displayed. */
export function redactText(value: string): string {
  return value
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi, '$1[redacted]@')
    .replace(secretParameter, '$1[redacted]')
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]+/gi, '$1 [redacted]');
}

export function describeError(error: unknown): string {
  return safeText(redactText(error instanceof Error ? error.message : String(error)));
}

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

export interface Conversation {
  entries: { id: string; role: string; text: string }[];
  approvals: { id: string; name: string; args: string }[];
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

export function accumulate(state: Conversation, chunk: PlatformThreadChunk): Conversation {
  if (chunk.type === 'data-user-message' || chunk.type === 'data-user-message-pending') {
    if (!isRecord(chunk.data) || typeof chunk.data.id !== 'string') return state;
    const { id, contents, metadata } = chunk.data;
    const clientId = isRecord(metadata) ? metadata.clientMessageId : undefined;
    const entry = { id, role: 'user', text: messageText(contents) };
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
      entries: chunk.payload.messages.map(message => ({
        id: message.id,
        // Sends are stored as user-typed signals; show them as the user's own messages.
        role: message.role === 'signal' && message.type === 'user' ? 'user' : message.role,
        text: messageText(message.content),
      })),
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
      ...state,
      status: 'Approval required',
      approvals: [
        ...state.approvals.filter(item => item.id !== chunk.payload.toolCallId),
        {
          id: chunk.payload.toolCallId,
          name: chunk.payload.toolName,
          args: safeText(JSON.stringify(chunk.payload.args)),
        },
      ],
    };
  if (chunk.type === 'tool-call-resumed')
    return {
      ...state,
      approvals: state.approvals.filter(item => item.id !== chunk.payload.toolCallId),
      status: 'Running',
    };
  if (chunk.type === 'tool-call' || chunk.type === 'tool-result') {
    const id = `tool:${chunk.payload.toolCallId}`;
    const text = safeText(
      `${chunk.payload.toolName}: ${chunk.type === 'tool-call' ? 'running' : JSON.stringify(chunk.payload.result)}`,
    );
    return { ...state, entries: [...state.entries.filter(item => item.id !== id), { id, role: 'tool', text }] };
  }
  if (chunk.type === 'error') return { ...state, status: describeError(chunk.payload.error), activeRunId: undefined };
  return state;
}
