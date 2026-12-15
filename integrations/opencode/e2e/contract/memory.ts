import { fileURLToPath } from 'node:url';
import type { MastraDBMessage } from '@mastra/core/agent';
import type { ObservationalMemory } from '@mastra/memory/processors';
import type { Plugin } from '@opencode/plugin';
import type { SessionRequestMessage } from '@opencode/plugin/promise/session';
import { coverageProblems, trackCall } from '../../src/__tests__/test-utils/coverage.js';
import type { CallTracking, ViewUnit } from '../../src/__tests__/test-utils/coverage.js';
import { viewUnits } from '../../src/__tests__/test-utils/turn.js';
import type { ProcessRuntime } from '../../src/server/runtime.js';
import { messageText, sharedRuntime } from './harness.js';
import type { ChatMessage, ChatRequest, Harness, PluginEntry } from './harness.js';

// The built plugin's runtime, typed from source.
export function runtime(): ProcessRuntime {
  return sharedRuntime()!.runtime as unknown as ProcessRuntime;
}

export async function units(sessionID: string): Promise<MastraDBMessage[]> {
  const { messages } = await runtime()
    .engine(sessionID)
    .getStorage()
    .listMessages({ threadId: sessionID, perPage: false, orderBy: { field: 'createdAt', direction: 'ASC' } });
  return messages;
}

// Observer and Reflector requests arrive with no tools offered; the engine rejects repeated facts.
export function scriptMemoryModels(harness: Harness): { observer: ChatRequest[] } {
  const observer: ChatRequest[] = [];
  harness.model.script(request => {
    if (request.tools.length > 0) return undefined;
    const system = request.system.join('\n');
    if (system.includes('observation reflector')) {
      return {
        text: '<observations>\n* 🔴 (10:00) Reflection: the user works through numbered requests.\n</observations>',
      };
    }
    if (!system.includes('memory consciousness')) return undefined;
    const call = observer.push(request);
    const facts = Array.from(
      { length: 8 },
      (_, i) =>
        `* 🟡 (10:${String(i).padStart(2, '0')}) Observation ${call}.${i}: the user sent request part ${call * 10 + i}.`,
    );
    return { text: ['<observations>', ...facts, '</observations>'].join('\n') };
  });
  return { observer };
}

export function bulk(label: string, tokens: number): string {
  return Array.from(
    { length: Math.ceil(tokens / 12) },
    (_, i) => `${label} item ${i} value ${i * 7} note ${i * 13}`,
  ).join('\n');
}

export function invalid(messages: ChatMessage[]): string[] {
  const problems: string[] = [];
  const first = messages.find(message => message.role !== 'system');
  if (first?.role !== 'user') problems.push(`first message is ${first?.role}`);
  let open = new Set<string>();
  for (const [index, message] of messages.entries()) {
    if (message.role === 'tool') {
      if (!open.delete(message.tool_call_id ?? '')) problems.push(`orphan tool result at ${index}`);
      continue;
    }
    if (open.size > 0) problems.push(`tool calls without results before ${index}`);
    open = new Set((message.tool_calls ?? []).map(call => call.id));
  }
  if (open.size > 0) problems.push('tool calls without results at the end');
  return problems;
}

export function texts(request: ChatRequest): string[] {
  return request.messages.filter(message => message.role !== 'system').map(messageText);
}

export function agentRequests(harness: Harness, since = 0): ChatRequest[] {
  return harness.model.requests.slice(since).filter(request => request.tools.length > 0);
}

interface Before {
  sessionID: string;
  seq: number;
  view: ViewUnit[];
  restarted: boolean;
  /** Stored units no earlier view held: idle mirroring, attach, fork copies. */
  storedOutside: Set<string>;
}

const seenBySession = new Map<string, Set<string>>();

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

/** Records each call's view before the plugin's hook; the after-plugin records the result. */
export const beforePlugin: Plugin.Plugin = {
  id: 'mastra-om-before',
  async setup(ctx) {
    await ctx.session.hook('context', async event => {
      const plugin = sharedRuntime()?.runtime as { session?: (id: string) => { lastUserId?: string } } | undefined;
      const state = plugin?.session?.(event.sessionID);
      // Pushed before the first await, so calls keep their order.
      const entry: Before = {
        sessionID: event.sessionID,
        seq: befores.filter(call => call.sessionID === event.sessionID).length,
        view: viewUnits(event.messages as SessionRequestMessage[]),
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

export const AFTER_PLUGIN: PluginEntry = {
  package: fileURLToPath(new URL('./fixtures/after-plugin/', import.meta.url)),
};

/** Pairs calls by session and sequence and reports a count mismatch instead of pairing wrong calls. */
export function coverage(sessionID: string): string[] {
  const ins = befores.filter(call => call.sessionID === sessionID);
  const outs = afters.filter(call => call.sessionID === sessionID);
  if (ins.length !== outs.length) {
    return [`${ins.length} calls were recorded before the plugin and ${outs.length} after it`];
  }
  const engine = runtime().engine(sessionID);
  const problems: string[] = [];
  const tracking: CallTracking = new Map();
  let floorBefore: string[] = [];
  for (const before of ins) {
    const out = outs[before.seq]!;
    const { unread, firstSeen } = trackCall(tracking, {
      sessionID,
      units: before.view,
      step: out.step ?? 0,
      restarted: before.restarted,
      storedOutside: before.storedOutside,
    });
    if (out.rows !== undefined) {
      const rows = out.rows.map(row => ({ ...row, createdAt: new Date(row.createdAt) }));
      const checkpoints = new Set(before.view.filter(unit => unit.origin === 'checkpoint').map(unit => unit.id));
      for (const problem of coverageProblems({
        engine,
        rows,
        record: out.record == null ? null : reviveRecord(out.record),
        sent: new Set(out.sent),
        view: new Set(before.view.map(unit => unit.id)),
        checkpointSent: out.sent.some(id => checkpoints.has(id)),
        unread,
        floor: new Set([...((out.step ?? 0) > 0 ? floorBefore : []), ...(out.floor ?? [])]),
        firstSeen,
      })) {
        problems.push(`call ${before.seq}: ${problem}`);
      }
    }
    floorBefore = out.floor ?? [];
  }
  return problems;
}

function reviveRecord(record: NonNullable<After['record']>): NonNullable<After['record']> {
  const lastObservedAt = record.lastObservedAt === undefined ? undefined : new Date(record.lastObservedAt);
  return { ...record, ...(lastObservedAt === undefined ? {} : { lastObservedAt }) };
}
