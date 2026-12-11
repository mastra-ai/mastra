import { messageText, sharedRuntime } from './harness.js';
import type { ChatMessage, ChatRequest, Harness } from './harness.js';

// Shared pieces of the host history contract tests: scripted Observer and Reflector replies, the
// built plugin's runtime as the tests read it, and a request validity check.

/** The part of the built plugin's runtime the tests read. */
export interface RuntimeLike {
  shared<T>(key: string, init: () => T): T;
  engine(sessionID: string): {
    getRecord(threadId: string, resourceId?: string): Promise<{ activeObservations?: string; lastObservedAt?: Date } | null>;
    getStorage(): {
      listMessages(input: {
        threadId: string;
        perPage: false;
        orderBy: { field: 'createdAt'; direction: 'ASC' };
      }): Promise<{ messages: Array<{ id: string; content: unknown }> }>;
    };
  };
  status: {
    get(sessionID: string): { managed: boolean; reason?: string };
    recent(sessionID: string): Array<{ kind: string; text: string }>;
  };
}

/** The built plugin's runtime; the plugin must have loaded in some location. */
export function runtime(): RuntimeLike {
  return sharedRuntime()!.runtime as unknown as RuntimeLike;
}

/** The stored units of a session, oldest first. */
export async function units(sessionID: string): Promise<Array<{ id: string; content: unknown }>> {
  const { messages } = await runtime()
    .engine(sessionID)
    .getStorage()
    .listMessages({ threadId: sessionID, perPage: false, orderBy: { field: 'createdAt', direction: 'ASC' } });
  return messages;
}

/**
 * Answers Observer and Reflector requests, which arrive on helper sessions with no tools offered,
 * and records the Observer's. Observer output has distinct facts, as the engine requires.
 */
export function scriptMemoryModels(harness: Harness): { observer: ChatRequest[] } {
  const observer: ChatRequest[] = [];
  harness.model.script((request) => {
    if (request.tools.length > 0) return undefined;
    const system = request.system.join('\n');
    if (system.includes('observation reflector')) {
      return { text: '<observations>\n* 🔴 (10:00) Reflection: the user works through numbered requests.\n</observations>' };
    }
    if (!system.includes('memory consciousness')) return undefined;
    const call = observer.push(request);
    const facts = Array.from(
      { length: 8 },
      (_, i) => `* 🟡 (10:${String(i).padStart(2, '0')}) Observation ${call}.${i}: the user sent request part ${call * 10 + i}.`,
    );
    return { text: ['<observations>', ...facts, '</observations>'].join('\n') };
  });
  return { observer };
}

/** Distinct prompt text of about `tokens` tokens, labelled so tests can find it in requests. */
export function bulk(label: string, tokens: number): string {
  return Array.from({ length: Math.ceil(tokens / 12) }, (_, i) => `${label} item ${i} value ${i * 7} note ${i * 13}`).join(
    '\n',
  );
}

/** Problems that would make a provider reject a chat completions request. */
export function invalid(messages: ChatMessage[]): string[] {
  const problems: string[] = [];
  const first = messages.find((message) => message.role !== 'system');
  if (first?.role !== 'user') problems.push(`first message is ${first?.role}`);
  let open = new Set<string>();
  for (const [index, message] of messages.entries()) {
    if (message.role === 'tool') {
      if (!open.delete(message.tool_call_id ?? '')) problems.push(`orphan tool result at ${index}`);
      continue;
    }
    if (open.size > 0) problems.push(`tool calls without results before ${index}`);
    open = new Set((message.tool_calls ?? []).map((call) => call.id));
  }
  if (open.size > 0) problems.push('tool calls without results at the end');
  return problems;
}

/** Every non-system message text of a request. */
export function texts(request: ChatRequest): string[] {
  return request.messages.filter((message) => message.role !== 'system').map(messageText);
}

/** The agent-loop requests (those offering tools) the model received from `since` on. */
export function agentRequests(harness: Harness, since = 0): ChatRequest[] {
  return harness.model.requests.slice(since).filter((request) => request.tools.length > 0);
}
