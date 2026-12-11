import { fileURLToPath } from 'node:url';
import type { Plugin } from '@opencode/plugin';
import type { HookMessage, MastraDBMessage, ObservationalMemory } from '../../src/server/contracts.js';
import { toUnits } from '../../src/server/units.js';
import { coverageProblems, unreadUnits } from '../support/coverage.js';
import type { ViewUnit } from '../support/coverage.js';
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
  /** The call's position among the session's calls, from 0. */
  seq: number;
  view: ViewUnit[];
  /** Whether the driver had no turn opener yet, which its unread rule treats as a restart. */
  restarted: boolean;
  /**
   * Units stored before this call that no earlier view of the session held: written outside a
   * call, by idle mirroring, attach or a fork's copies.
   */
  storedOutside: Set<string>;
}

/** Every unit any recorded view of a session held. */
const seenBySession = new Map<string, Set<string>>();

/** One call as test/fixtures/after-plugin recorded it. */
interface After {
  sessionID: string;
  sent: string[];
  rows?: MastraDBMessage[];
  record?: Parameters<ObservationalMemory['getUnobservedMessages']>[1];
  step?: number;
  floor?: string[];
}

const befores: Before[] = [];
const afters = ((globalThis as Record<symbol, unknown>)[Symbol.for('mastra-om.after')] ??= []) as After[];

/** Records each `context` call's view before the plugin's hook runs. Pass it as an in-process plugin. */
export const beforePlugin: Plugin.Plugin = {
  id: 'mastra-om-before',
  async setup(ctx) {
    await ctx.session.hook('context', async (event) => {
      const plugin = sharedRuntime()?.runtime as { session?: (id: string) => { lastUserId?: string } } | undefined;
      const state = plugin?.session?.(event.sessionID);
      // Pushed before the first await, so calls keep their order.
      const entry: Before = {
        sessionID: event.sessionID,
        seq: befores.filter((call) => call.sessionID === event.sessionID).length,
        view: toUnits(event.messages as HookMessage[]).units.map((unit) => ({
          id: unit.hostId,
          role: unit.role,
          origin: unit.origin,
          calledTools: unit.parts.some((part) => part.type === 'tool-invocation'),
        })),
        restarted: state?.lastUserId === undefined,
        storedOutside: new Set(),
      };
      befores.push(entry);
      const seen = seenBySession.get(event.sessionID) ?? new Set<string>();
      if (plugin !== undefined) {
        for (const unit of await units(event.sessionID).catch(() => [])) {
          if (!seen.has(unit.id)) entry.storedOutside.add(unit.id);
        }
      }
      for (const unit of entry.view) seen.add(unit.id);
      seenBySession.set(event.sessionID, seen);
    });
  },
};

/** The recording plugin that runs after this one; list it after the plugin in `packages`. */
export const AFTER_PLUGIN: PluginEntry = {
  package: fileURLToPath(new URL('../fixtures/after-plugin/', import.meta.url)),
};

/**
 * The turn driver's coverage invariant (test/support/coverage.ts) over every recorded `context`
 * call of a managed session. Calls are paired by session and sequence: the after-plugin records
 * every call once, in order, so a count that differs between the two sides is reported instead of
 * pairing the wrong calls.
 */
export function coverage(sessionID: string): string[] {
  const ins = befores.filter((call) => call.sessionID === sessionID);
  const outs = afters.filter((call) => call.sessionID === sessionID);
  if (ins.length !== outs.length) {
    return [`${ins.length} calls were recorded before the plugin and ${outs.length} after it`];
  }
  const engine = runtime().engine(sessionID);
  const problems: string[] = [];
  let previous: Set<string> | undefined;
  let previousUnread: Set<string> | undefined;
  let previousFirstSeen = new Set<string>();
  let floorBefore: string[] = [];
  for (const before of ins) {
    const out = outs[before.seq]!;
    const unread = unreadUnits({
      units: before.view,
      previous,
      previousUnread,
      step: out.step ?? 0,
      restarted: before.restarted,
      storedOutside: before.storedOutside,
    });
    const ids = before.view.map((unit) => unit.id);
    const retry = previous !== undefined && ids.length === previous.size && ids.every((id) => previous!.has(id));
    const firstSeen = retry ? previousFirstSeen : new Set(ids.filter((id) => !previous?.has(id)));
    previous = new Set(ids);
    previousUnread = unread;
    previousFirstSeen = firstSeen;
    if (out.rows !== undefined) {
      const rows = out.rows.map((row) => ({ ...row, createdAt: new Date(row.createdAt) }));
      const checkpoints = new Set(before.view.filter((unit) => unit.origin === 'checkpoint').map((unit) => unit.id));
      for (const problem of coverageProblems({
        engine,
        rows,
        record: out.record === undefined ? null : reviveRecord(out.record),
        sent: new Set(out.sent),
        view: previous,
        checkpointSent: out.sent.some((id) => checkpoints.has(id)),
        unread,
        floor: new Set([...floorBefore, ...(out.floor ?? [])]),
        firstSeen,
      })) {
        problems.push(`call ${before.seq}: ${problem}`);
      }
    }
    floorBefore = out.floor ?? [];
  }
  return problems;
}

/** A record read back from JSON, with its dates restored. */
function reviveRecord(record: NonNullable<After['record']>): NonNullable<After['record']> {
  const lastObservedAt = record.lastObservedAt === undefined ? undefined : new Date(record.lastObservedAt);
  return { ...record, ...(lastObservedAt === undefined ? {} : { lastObservedAt }) };
}
