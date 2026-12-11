import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { messageText, sharedRuntime, startHarness } from './harness.js';
import type { ChatMessage, ChatRequest, Harness } from './harness.js';

// A long scripted session in a real in-process OpenCode host with the built plugin: the agent
// reads files in a tool loop over several user turns, which drives background buffering, an
// activation, one blocking observation and a reflection. Every request the model receives is
// checked for validity, and the observation chunks in the system parts for a stable prefix.

/** The part of the plugin runtime the test reads. */
interface RuntimeLike {
  shared<T>(key: string, init: () => T): T;
  engine(sessionID: string): {
    getRecord(threadId: string, resourceId?: string): Promise<{ generationCount: number; activeObservations?: string } | null>;
  };
  status: { recent(sessionID: string): Array<{ kind: string; text: string; role?: string }> };
}

/** One hook call as the driver records it. */
interface HookDuration {
  sessionID: string;
  step: number;
  ms: number;
  start: number;
  end: number;
}

let harness: Harness;
const helperRequests: Array<{ at: number; role: 'observer' | 'reflector'; request: ChatRequest }> = [];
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
  });
  // Observer and Reflector requests arrive on the helper session with no tools offered.
  harness.model.script((request) => {
    if (request.tools.length > 0) return undefined;
    const system = request.system.join('\n');
    if (system.includes('observation reflector')) {
      helperRequests.push({ at: Date.now(), role: 'reflector', request });
      reflectorCalls += 1;
      return {
        text: `<observations>\n* 🔴 (10:00) Reflection ${reflectorCalls}: the agent mapped the modules and their exports.\n</observations>`,
      };
    }
    if (system.includes('memory consciousness')) {
      helperRequests.push({ at: Date.now(), role: 'observer', request });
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

/** The observation chunks among a request's system texts. */
function chunks(request: ChatRequest): string[] {
  return request.system.flatMap((text) => text.split(/(?=<observations>)/)).filter((text) => text.startsWith('<observations>'));
}

describe('a long session in OpenCode', () => {
  test('buffers, activates, blocks once and reflects, with valid requests and a stable system prefix', async () => {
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
    await new Promise((resolve) => setTimeout(resolve, 500));

    const agent = harness.model.requests.filter((request) => request.tools.length > 0);
    for (const [index, request] of agent.entries()) {
      expect(invalid(request.messages), `request ${index}`).toEqual([]);
    }

    // Blocking: the Observer read the schema while the hook that triggered it was still running.
    const hooks = runtime.shared<HookDuration[]>('mastra-om.turn.durations', () => []).filter(
      (entry) => entry.sessionID === session.id,
    );
    const during = (at: number) => hooks.some((hook) => hook.start <= at && at <= hook.end);
    const blocking = helperRequests.filter(
      (entry) => entry.role === 'observer' && entry.request.user.some((text) => text.includes('SCHEMA')) && during(entry.at),
    );
    expect(blocking).toHaveLength(1);
    // Buffering: some Observer requests ran in the background, between hook calls.
    expect(helperRequests.some((entry) => entry.role === 'observer' && !during(entry.at))).toBe(true);

    // With the preset the Reflector runs in the background and its result is activated, like
    // buffered observations.
    const activity = runtime.status.recent(session.id);
    expect(activity.some((entry) => entry.kind === 'activation' && entry.role === 'observer')).toBe(true);
    expect(activity.some((entry) => entry.kind === 'activation' && entry.role === 'reflector')).toBe(true);
    expect(reflectorCalls).toBeGreaterThan(0);
    const record = await runtime.engine(session.id).getRecord(session.id, session.id);
    expect(record?.generationCount).toBeGreaterThan(0);

    // The plugin's messages reached the model: observations in system, the continuation first.
    const withObservations = agent.filter((request) => chunks(request).length > 0);
    expect(withObservations.length).toBeGreaterThan(0);
    for (const request of withObservations) {
      const first = request.messages.find((message) => message.role !== 'system')!;
      expect(messageText(first)).toContain('<system-reminder>');
      expect(request.system.at(-1)).toMatch(/<\/observations>$/);
    }

    // Observation chunks only grow at the end, except when a reflection rewrote them.
    let stable = 0;
    let rewrites = 0;
    for (let i = 1; i < withObservations.length; i += 1) {
      const before = chunks(withObservations[i - 1]!);
      const after = chunks(withObservations[i]!);
      if (before.every((chunk, index) => after[index] === chunk)) {
        if (before.length === after.length) stable += 1;
      } else {
        rewrites += 1;
      }
    }
    expect(stable).toBeGreaterThan(0);
    expect(rewrites).toBeLessThanOrEqual(record!.generationCount);

    const own = hooks.filter((hook) => hook.step >= 0);
    const quiet = own.filter((hook) => !helperRequests.some((entry) => hook.start <= entry.at && entry.at <= hook.end));
    const times = quiet.map((hook) => hook.ms).sort((a, b) => a - b);
    const at = (share: number) => times[Math.min(times.length - 1, Math.floor(times.length * share))]!;
    console.log(
      `[context contract] ${agent.length} requests, ${helperRequests.length} helper requests, ${own.length} hook calls; ` +
        `hook time without model calls over ${times.length} calls: median ${at(0.5).toFixed(1)} ms, ` +
        `p90 ${at(0.9).toFixed(1)} ms, max ${times.at(-1)!.toFixed(1)} ms; ${withObservations.length} requests with ` +
        `observations, stable pairs ${stable}, rewrites ${rewrites}, generation ${record!.generationCount}`,
    );
  });
});
