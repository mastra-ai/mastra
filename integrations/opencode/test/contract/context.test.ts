import { writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Plugin } from '@opencode/plugin';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
// Evaluated before the harness below, which clears the environment when it loads.
import { reportTiming } from '../support/timing.js';
import { startHarness } from './harness.js';
import type { Harness } from './harness.js';
import { AFTER_PLUGIN, agentRequests, beforePlugin, coverage, invalid, runtime } from './memory.js';

// A long scripted session in a real OpenCode host: a tool loop over several turns drives
// buffering, activations, a blocking observation and a reflection; every call is checked.

/** Fields the after-plugin (test/fixtures/after-plugin/index.mjs) records beyond what `coverage` reads. */
interface After {
  sessionID: string;
  end: number;
  at: number;
  system: string[];
  record?: { generationCount: number };
}

const afters = ((globalThis as Record<symbol, unknown>)[Symbol.for('mastra-om.after')] ??= []) as After[];
const starts: Array<{ sessionID: string; start: number; at: number }> = [];

/** Times the plugin's hook from outside: runs before it and records the start. */
const timer: Plugin.Plugin = {
  id: 'mastra-om-timer',
  async setup(ctx) {
    await ctx.session.hook('context', event => {
      starts.push({ sessionID: event.sessionID, start: performance.now(), at: Date.now() });
    });
  },
};

let harness: Harness;
const helperRequests: Array<{ at: number; role: 'observer' | 'reflector' }> = [];
let observerCalls = 0;
let reflectorCalls = 0;

function writeFile(directory: string, name: string, label: string, tokens: number): string {
  const lines = Array.from(
    { length: Math.ceil(tokens / 14) },
    (_, i) => `${label} line ${i}: alpha${i * 3} beta${i * 7} gamma${i * 11} delta${i * 13}`,
  );
  const file = path.join(directory, name);
  writeFileSync(file, lines.join('\n'));
  return file;
}

function observerReply(call: number): string {
  const facts = Array.from(
    { length: 10 },
    (_, i) =>
      `* 🟡 (10:${String(i).padStart(2, '0')}) Observation ${call}.${i}: the agent read module ${call * 10 + i} and noted its exports.`,
  );
  return [
    '<observations>',
    ...facts,
    '</observations>',
    '<current-task>',
    `- Primary: task ${call}`,
    '</current-task>',
  ].join('\n');
}

beforeAll(async () => {
  harness = await startHarness({
    options: { observation: { messageTokens: 5_000 }, reflection: { observationTokens: 1_000 } },
    plugins: [beforePlugin, timer],
    packages: [AFTER_PLUGIN],
  });
  harness.model.script(request => {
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

function chunks(system: string[]): string[] {
  return system.filter(text => text.startsWith('<observations>'));
}

/** The provider may join several system parts into one message, so chunks are split out of the text. */
function sentChunks(system: string[]): string[] {
  return system.flatMap(text => text.split(/(?=<observations>)/)).filter(text => text.startsWith('<observations>'));
}

describe('a long session in OpenCode', () => {
  test('buffers, activates, blocks and reflects, sending every unit once with a stable system prefix', async () => {
    const session = await harness.session('context');
    const directory = harness.location('context').directory;
    await harness.plugin('context', 'mastra-om');

    const turns: Array<{ prompt: string; files: string[] }> = [];
    for (let turn = 0; turn < 8; turn += 1) {
      // Turn 3 reads one file far past the blocking threshold of 1.5 x 5,000.
      turns.push(
        turn === 3
          ? { prompt: 'Read the generated schema.', files: [writeFile(directory, 'schema.txt', 'SCHEMA', 9_000)] }
          : {
              prompt: `Read the next two modules, part ${turn}.`,
              files: [0, 1].map(i => writeFile(directory, `module-${turn}-${i}.txt`, `MODULE${turn}${i}`, 1_400)),
            },
      );
    }
    for (const turn of turns) {
      harness.model.enqueue(...turn.files.map(file => ({ toolCalls: [{ name: 'read', input: { path: file } }] })), {
        text: `Done: ${turn.prompt}`,
      });
      const end = await harness.prompt(session.id, turn.prompt);
      expect(end.type).toBe('session.execution.succeeded');
    }
    const engine = runtime().engine(session.id) as unknown as {
      settled(input: { threadId: string }): Promise<void>;
      getRecord(threadId: string, resourceId?: string): Promise<{ generationCount: number } | null>;
    };
    await engine.settled({ threadId: session.id });

    const agent = agentRequests(harness);
    for (const [index, request] of agent.entries()) expect(invalid(request.messages), `request ${index}`).toEqual([]);
    const ins = starts.filter(call => call.sessionID === session.id);
    const outs = afters.filter(call => call.sessionID === session.id);
    expect(outs).toHaveLength(ins.length);
    expect(outs).toHaveLength(agent.length);
    expect(coverage(session.id)).toEqual([]);

    // A blocking observation ended inside a hook call; buffered Observer and Reflector results were activated.
    const activity = runtime().status.recent(session.id) as unknown as Array<{
      at: number;
      kind: string;
      role?: string;
    }>;
    const inside = (at: number) => ins.some((call, index) => call.at <= at && at <= outs[index]!.at);
    expect(activity.some(entry => entry.kind === 'observation' && inside(entry.at))).toBe(true);
    expect(activity.some(entry => entry.kind === 'activation' && entry.role === 'observer')).toBe(true);
    expect(activity.some(entry => entry.kind === 'activation' && entry.role === 'reflector')).toBe(true);
    expect(reflectorCalls).toBeGreaterThan(0);
    expect((await engine.getRecord(session.id, session.id))?.generationCount).toBeGreaterThan(0);

    // Once observations exist, the continuation opens the messages and a chunk closes the system.
    const withObservations = agent.filter(request => sentChunks(request.system).length > 0);
    expect(withObservations.length).toBeGreaterThan(0);
    for (const request of withObservations) {
      const first = request.messages.find(message => message.role !== 'system')!;
      expect(typeof first.content === 'string' ? first.content : JSON.stringify(first.content)).toContain(
        '<system-reminder>',
      );
      expect(request.system.at(-1)).toMatch(/<\/observations>$/);
    }

    // Within one generation the chunks only grow at the end, so the provider's cached prefix holds.
    let samePrefix = 0;
    for (let i = 1; i < outs.length; i += 1) {
      const [a, b] = [outs[i - 1]!, outs[i]!];
      if (a.record?.generationCount !== b.record?.generationCount) continue;
      expect(chunks(b.system).slice(0, chunks(a.system).length), `calls ${i - 1} and ${i}`).toEqual(chunks(a.system));
      if (chunks(a.system).length > 0) samePrefix += 1;
    }
    expect(samePrefix).toBeGreaterThan(0);

    // The hook's own time, for calls during which no Observer or Reflector request was made.
    const times = ins
      .map((call, index) => ({ ms: outs[index]!.end - call.start, from: call.at, to: outs[index]!.at }))
      .filter(call => !helperRequests.some(request => call.from <= request.at && request.at <= call.to))
      .map(call => call.ms)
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
