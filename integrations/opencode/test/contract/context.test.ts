import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from '@opencode/plugin';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { HookMessage, MastraDBMessage, ObservationalMemory } from '../../src/server/contracts.js';
import { toUnits } from '../../src/server/units.js';
import { coverageProblems, unreadUnits } from '../support/coverage.js';
import type { ViewUnit } from '../support/coverage.js';
// Evaluated before the harness below, which clears the environment when it loads.
import { reportTiming } from '../support/timing.js';
import { sharedRuntime, startHarness } from './harness.js';
import type { ChatMessage, Harness } from './harness.js';

// A long scripted session in a real in-process OpenCode host with the built plugin: the agent
// reads files in a tool loop over several user turns, which drives background buffering,
// activations, a blocking observation and a reflection. Two more plugins bracket the plugin's
// `context` hook: an in-process one runs before it (SDK plugins boot first,
// packages/core/src/plugin/supervisor.ts) and the after-plugin package runs after it. Together
// they record every call's input, output, storage and record, which the test checks for the
// context invariant, the request's validity and a stable system prefix, and they time the hook
// from outside.

/** The part of the plugin runtime the test reads. */
interface RuntimeLike {
  engine(sessionID: string): Pick<ObservationalMemory, 'getUnobservedMessages' | 'settled'> & {
    getRecord(threadId: string, resourceId?: string): Promise<{ generationCount: number } | null>;
  };
  status: { recent(sessionID: string): Array<{ at: number; kind: string; text: string; role?: string }> };
}

/** One call as the before-hook saw it. */
interface Before {
  sessionID: string;
  start: number;
  at: number;
  view: ViewUnit[];
}

/** One call as the after-plugin recorded it (test/fixtures/after-plugin/index.mjs). */
interface After {
  sessionID: string;
  end: number;
  at: number;
  sent: string[];
  system: string[];
  rows?: MastraDBMessage[];
  record?: Parameters<ObservationalMemory['getUnobservedMessages']>[1] & { generationCount: number };
  step?: number;
  floor?: string[];
}

const AFTER_PLUGIN = { package: fileURLToPath(new URL('../fixtures/after-plugin/', import.meta.url)) };
const befores: Before[] = [];
const afters = ((globalThis as Record<symbol, unknown>)[Symbol.for('mastra-om.after')] ??= []) as After[];

/** Runs its `context` hook before the plugin's and records the call's view and start. */
const before: Plugin.Plugin = {
  id: 'mastra-om-before',
  async setup(ctx) {
    await ctx.session.hook('context', (event) => {
      const start = performance.now();
      const at = Date.now();
      befores.push({
        sessionID: event.sessionID,
        start,
        at,
        view: toUnits(event.messages as HookMessage[]).units.map((unit) => ({
          id: unit.hostId,
          role: unit.role,
          origin: unit.origin,
          calledTools: unit.parts.some((part) => part.type === 'tool-invocation'),
        })),
      });
    });
  },
};

let harness: Harness;
const helperRequests: Array<{ at: number; role: 'observer' | 'reflector' }> = [];
let observerCalls = 0;
let reflectorCalls = 0;

/** A file of about `tokens` tokens whose lines carry `label`. */
function writeFile(directory: string, name: string, label: string, tokens: number): string {
  const lines = Array.from(
    { length: Math.ceil(tokens / 14) },
    (_, i) => `${label} line ${i}: alpha${i * 3} beta${i * 7} gamma${i * 11} delta${i * 13}`,
  );
  const file = path.join(directory, name);
  writeFileSync(file, lines.join('\n'));
  return file;
}

/** Observer output with distinct facts the engine accepts, about 30 tokens per line. */
function observerReply(call: number): string {
  const facts = Array.from(
    { length: 10 },
    (_, i) => `* 🟡 (10:${String(i).padStart(2, '0')}) Observation ${call}.${i}: the agent read module ${call * 10 + i} and noted its exports.`,
  );
  return ['<observations>', ...facts, '</observations>', '<current-task>', `- Primary: task ${call}`, '</current-task>'].join(
    '\n',
  );
}

beforeAll(async () => {
  harness = await startHarness({
    options: { observation: { messageTokens: 5_000 }, reflection: { observationTokens: 1_000 } },
    plugins: [before],
    packages: [AFTER_PLUGIN],
  });
  // Observer and Reflector requests arrive on the helper session with no tools offered.
  harness.model.script((request) => {
    if (request.tools.length > 0) return undefined;
    const system = request.system.join('\n');
    if (system.includes('observation reflector')) {
      helperRequests.push({ at: Date.now(), role: 'reflector' });
      reflectorCalls += 1;
      return {
        text: `<observations>\n* 🔴 (10:00) Reflection ${reflectorCalls}: the agent mapped the modules and their exports.\n</observations>`,
      };
    }
    if (system.includes('memory consciousness')) {
      helperRequests.push({ at: Date.now(), role: 'observer' });
      return { text: observerReply(observerCalls++) };
    }
    return undefined;
  });
});

afterAll(async () => {
  await harness?.close();
});

/** Problems that would make a provider reject a chat completions request. */
function invalid(messages: ChatMessage[]): string[] {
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

/** The observation chunks among the system parts the hook produced. */
function chunks(system: string[]): string[] {
  return system.filter((text) => text.startsWith('<observations>'));
}

/**
 * The observation chunks of a request as the model received it. The OpenAI-compatible provider
 * may send several system parts as one system message, so the chunks are split out of the text.
 */
function sentChunks(system: string[]): string[] {
  return system.flatMap((text) => text.split(/(?=<observations>)/)).filter((text) => text.startsWith('<observations>'));
}

describe('a long session in OpenCode', () => {
  test('buffers, activates, blocks and reflects, sending every unit once with a stable system prefix', async () => {
    const session = await harness.session('context');
    const directory = harness.location('context').directory;
    await harness.plugin('context', 'mastra-om');
    const runtime = sharedRuntime()!.runtime as unknown as RuntimeLike;

    const turns: Array<{ prompt: string; files: string[] }> = [];
    for (let turn = 0; turn < 3; turn += 1) {
      turns.push({
        prompt: `Read the next two modules, part ${turn}.`,
        files: [0, 1].map((i) => writeFile(directory, `module-${turn}-${i}.txt`, `MODULE${turn}${i}`, 1_400)),
      });
    }
    // One read far past the blocking threshold of 1.5 x 5,000.
    turns.push({ prompt: 'Read the generated schema.', files: [writeFile(directory, 'schema.txt', 'SCHEMA', 9_000)] });
    for (let turn = 4; turn < 8; turn += 1) {
      turns.push({
        prompt: `Read the next two modules, part ${turn}.`,
        files: [0, 1].map((i) => writeFile(directory, `module-${turn}-${i}.txt`, `MODULE${turn}${i}`, 1_400)),
      });
    }

    for (const turn of turns) {
      harness.model.enqueue(
        ...turn.files.map((file) => ({ toolCalls: [{ name: 'read', input: { path: file } }] })),
        { text: `Done: ${turn.prompt}` },
      );
      const end = await harness.prompt(session.id, turn.prompt);
      expect(end.type).toBe('session.execution.succeeded');
    }
    await runtime.engine(session.id).settled({ threadId: session.id });

    // Every request the model received is valid.
    const agent = harness.model.requests.filter((request) => request.tools.length > 0);
    for (const [index, request] of agent.entries()) {
      expect(invalid(request.messages), `request ${index}`).toEqual([]);
    }

    // Every call sends each stored unit once, raw or as observations.
    const ins = befores.filter((call) => call.sessionID === session.id);
    const outs = afters.filter((call) => call.sessionID === session.id);
    expect(outs).toHaveLength(ins.length);
    expect(outs).toHaveLength(agent.length);
    const engine = runtime.engine(session.id);
    let previous: Set<string> | undefined = new Set();
    let previousUnread: Set<string> | undefined;
    let floorBefore: string[] = [];
    outs.forEach((out, index) => {
      const view = ins[index]!.view;
      const unread = unreadUnits({ units: view, previous, previousUnread, step: out.step ?? 0, restarted: false });
      const problems = coverageProblems({
        engine,
        rows: out.rows ?? [],
        record: out.record ?? null,
        sent: new Set(out.sent),
        view: new Set(view.map((unit) => unit.id)),
        checkpointSent: false,
        unread,
        floor: new Set([...floorBefore, ...(out.floor ?? [])]),
        firstSeen: new Set(view.map((unit) => unit.id).filter((id) => !previous?.has(id))),
      });
      expect(problems, `call ${index}`).toEqual([]);
      previous = new Set(view.map((unit) => unit.id));
      previousUnread = unread;
      floorBefore = out.floor ?? [];
    });

    // A blocking observation ended inside a hook call, between the two bracketing hooks; background
    // buffering was activated, and the Reflector's background result too.
    const activity = runtime.status.recent(session.id);
    const inside = (at: number) => ins.some((call, index) => call.at <= at && at <= outs[index]!.at);
    expect(activity.some((entry) => entry.kind === 'observation' && inside(entry.at))).toBe(true);
    expect(activity.some((entry) => entry.kind === 'activation' && entry.role === 'observer')).toBe(true);
    expect(activity.some((entry) => entry.kind === 'activation' && entry.role === 'reflector')).toBe(true);
    expect(reflectorCalls).toBeGreaterThan(0);
    expect((await engine.getRecord(session.id, session.id))?.generationCount).toBeGreaterThan(0);

    // Once observations exist, the continuation opens the messages and a chunk closes the system.
    const withObservations = agent.filter((request) => sentChunks(request.system).length > 0);
    expect(withObservations.length).toBeGreaterThan(0);
    for (const request of withObservations) {
      const first = request.messages.find((message) => message.role !== 'system')!;
      expect(typeof first.content === 'string' ? first.content : JSON.stringify(first.content)).toContain(
        '<system-reminder>',
      );
      expect(request.system.at(-1)).toMatch(/<\/observations>$/);
    }

    // Within one generation of observations the chunks only grow at the end, so the provider's
    // cached prefix holds until a reflection rewrites them.
    let samePrefix = 0;
    for (let i = 1; i < outs.length; i += 1) {
      const a = outs[i - 1]!;
      const b = outs[i]!;
      if (a.record?.generationCount !== b.record?.generationCount) continue;
      const before = chunks(a.system);
      const after = chunks(b.system);
      expect(after.slice(0, before.length), `calls ${i - 1} and ${i}`).toEqual(before);
      if (before.length > 0) samePrefix += 1;
    }
    expect(samePrefix).toBeGreaterThan(0);

    // The hook's own time, measured between the two bracketing hooks, for calls during which no
    // Observer or Reflector request was made.
    const times = ins
      .map((call, index) => ({ ms: outs[index]!.end - call.start, from: call.at, to: outs[index]!.at }))
      .filter((call) => !helperRequests.some((request) => call.from <= request.at && request.at <= call.to))
      .map((call) => call.ms)
      .sort((a, b) => a - b);
    const at = (share: number) => times[Math.min(times.length - 1, Math.floor(times.length * share))]!;
    reportTiming(
      `[context contract] ${agent.length} requests, ${helperRequests.length} helper requests; hook time over ` +
        `${times.length} calls without model requests: median ${at(0.5).toFixed(1)} ms, p90 ${at(0.9).toFixed(1)} ms, ` +
        `max ${times.at(-1)!.toFixed(1)} ms; ${withObservations.length} requests with observations, ` +
        `${samePrefix} consecutive pairs within one generation`,
    );
  });
});
