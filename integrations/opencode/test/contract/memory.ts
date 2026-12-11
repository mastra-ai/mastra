import { fileURLToPath } from 'node:url';
import type { Plugin } from '@opencode/plugin';
import type { MastraDBMessage, ObservationalMemory } from '../../src/server/contracts.js';
import { coverageProblems } from '../support/coverage.js';
import { messageText, sharedRuntime } from './harness.js';
import type { ChatMessage, ChatRequest, Harness, PluginEntry } from './harness.js';

// Shared pieces of the host history contract tests: scripted Observer and Reflector replies, the
// built plugin's runtime as the tests read it, request checks, and the turn driver's coverage
// invariant over every `context` call (recorded by a plugin before this one and by
// test/fixtures/after-plugin after it).

/** The part of the built plugin's runtime the tests read. */
export interface RuntimeLike {
  engine(sessionID: string): Pick<ObservationalMemory, 'getUnobservedMessages'> & {
    getRecord(threadId: string, resourceId?: string): Promise<{ activeObservations?: string; lastObservedAt?: Date } | null>;
    getStorage(): {
      listMessages(input: {
        threadId: string;
        perPage: false;
        orderBy: { field: 'createdAt'; direction: 'ASC' };
      }): Promise<{ messages: MastraDBMessage[] }>;
    };
  };
  status: {
    get(sessionID: string): { managed: boolean; reason?: string; pendingTokens: number };
    recent(sessionID: string): Array<{ kind: string; text: string }>;
  };
}

/** The built plugin's runtime; the plugin must have loaded in some location. */
export function runtime(): RuntimeLike {
  return sharedRuntime()!.runtime as unknown as RuntimeLike;
}

/** The stored units of a session, oldest first. */
export async function units(sessionID: string): Promise<MastraDBMessage[]> {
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

/** One call as the recording plugin before this one saw it. */
interface Before {
  sessionID: string;
  view: string[];
}

/** One call as test/fixtures/after-plugin recorded it. */
interface After {
  sessionID: string;
  sent: string[];
  rows?: MastraDBMessage[];
  record?: Parameters<ObservationalMemory['getUnobservedMessages']>[1];
  lastUserId?: string;
  floor?: string[];
}

const befores: Before[] = [];
const afters = ((globalThis as Record<symbol, unknown>)[Symbol.for('mastra-om.after')] ??= []) as After[];

/** Records each `context` call's view before the plugin's hook runs. Pass it as an in-process plugin. */
export const beforePlugin: Plugin.Plugin = {
  id: 'mastra-om-before',
  async setup(ctx) {
    await ctx.session.hook('context', (event) => {
      befores.push({
        sessionID: event.sessionID,
        view: event.messages.map((message) => (message as { id?: string }).id ?? '-'),
      });
    });
  },
};

/** The recording plugin that runs after this one; list it after the plugin in `packages`. */
export const AFTER_PLUGIN: PluginEntry = {
  package: fileURLToPath(new URL('../fixtures/after-plugin/', import.meta.url)),
};

/**
 * The coverage invariant over every recorded `context` call of a managed session: each stored unit
 * is in the request or covered by the record. Units the model has not read may be both: the
 * current turn's, those new to the call, and the retention floor. A checkpoint the plugin wrote
 * carries the units OpenCode compacted as text.
 */
export function coverage(sessionID: string): string[] {
  const ins = befores.filter((call) => call.sessionID === sessionID);
  const outs = afters.filter((call) => call.sessionID === sessionID);
  const engine = runtime().engine(sessionID);
  const problems: string[] = [];
  let previous = new Set<string>();
  outs.forEach((out, index) => {
    const view = ins[index]?.view ?? [];
    if (out.rows === undefined) return;
    const opener = out.lastUserId === undefined ? -1 : view.indexOf(out.lastUserId);
    const exempt = new Set([
      ...(opener === -1 ? [] : view.slice(opener)),
      ...view.filter((id) => !previous.has(id)),
      ...(out.floor ?? []),
    ]);
    previous = new Set(view);
    const rows = out.rows.map((row) => ({ ...row, createdAt: new Date(row.createdAt) }));
    const record = out.record === undefined ? null : reviveRecord(out.record);
    const pluginCheckpoints = new Set(rows.filter(isPluginCheckpointRow).map((row) => row.id));
    for (const problem of coverageProblems({
      engine,
      rows,
      record,
      sent: new Set(out.sent),
      view: new Set(view),
      checkpointSent: out.sent.some((id) => pluginCheckpoints.has(id)),
      exempt,
    })) {
      problems.push(`call ${index}: ${problem}`);
    }
  });
  return problems;
}

/** A record read back from JSON, with its dates restored. */
function reviveRecord(record: NonNullable<After['record']>): NonNullable<After['record']> {
  const lastObservedAt = record.lastObservedAt === undefined ? undefined : new Date(record.lastObservedAt);
  return { ...record, ...(lastObservedAt === undefined ? {} : { lastObservedAt }) };
}

/** Whether a stored unit is a checkpoint the plugin wrote. */
function isPluginCheckpointRow(row: MastraDBMessage): boolean {
  const own = (row.content.metadata as Record<string, { cursor?: unknown }> | undefined)?.['mastra-om'];
  return typeof own?.cursor === 'number';
}
