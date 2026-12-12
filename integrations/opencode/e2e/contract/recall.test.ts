import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { messageText, sharedRuntime, startHarness } from './harness.js';
import type { ChatRequest, Harness } from './harness.js';

let harness: Harness;
let observerCalls = 0;

beforeAll(async () => {
  harness = await startHarness({ options: { observation: { messageTokens: 5_000 } } });
  harness.model.script(request => {
    if (request.tools.length > 0 || !request.system.join('\n').includes('memory consciousness')) return undefined;
    observerCalls += 1;
    const facts = Array.from(
      { length: 8 },
      (_, i) => `* 🟡 (10:0${i}) Observation ${observerCalls}.${i}: the agent read the build notes, part ${i * 7}.`,
    );
    return { text: ['<observations>', ...facts, '</observations>'].join('\n') };
  });
});

afterAll(async () => {
  await harness?.close();
});

function writeFile(directory: string, name: string, label: string, tokens: number): string {
  const lines = Array.from(
    { length: Math.ceil(tokens / 14) },
    (_, i) => `${label} line ${i}: alpha${i * 3} beta${i * 7}`,
  );
  const file = path.join(directory, name);
  writeFileSync(file, lines.join('\n'));
  return file;
}

function rangeIn(request: ChatRequest): [string, string] | undefined {
  const match = /_range: `([^`:]+):([^`]+)`_/.exec(request.system.join('\n'));
  return match ? [match[1]!, match[2]!] : undefined;
}

function toolResults(request: ChatRequest): string[] {
  return request.messages.filter(message => message.role === 'tool').map(messageText);
}

describe('recall in OpenCode', () => {
  test('the model reads its own earlier messages through an observation range', async () => {
    const session = await harness.session('recall');
    const directory = harness.location('recall').directory;
    await harness.plugin('recall', 'mastra-om');

    // The second read passes the blocking threshold (1.5 x 5,000), so the first turn is observed.
    const notes = writeFile(directory, 'notes.txt', 'NOTES', 1_500);
    harness.model.enqueue(
      { toolCalls: [{ name: 'read', input: { path: notes } }] },
      { text: 'The notes cover the build.' },
    );
    expect((await harness.prompt(session.id, 'Read the build notes, codename OSPREY.')).type).toBe(
      'session.execution.succeeded',
    );
    const schema = writeFile(directory, 'schema.txt', 'SCHEMA', 9_000);
    harness.model.enqueue({ toolCalls: [{ name: 'read', input: { path: schema } }] }, { text: 'The schema is large.' });
    expect((await harness.prompt(session.id, 'Read the generated schema.')).type).toBe('session.execution.succeeded');
    expect(observerCalls).toBeGreaterThan(0);

    let range: [string, string] | undefined;
    const stop = harness.model.script(request => {
      // Title requests carry the prompt too, but offer no tools.
      if (request.tools.length === 0 || !request.user.at(-1)?.includes('What codename did I give?')) return undefined;
      if (request.messages.at(-1)?.role === 'tool') return { text: 'The codename was OSPREY.' };
      range = rangeIn(request);
      if (range === undefined) return { text: 'No range in memory.' };
      return { toolCalls: [{ name: 'recall', input: { cursor: range[1], page: -1 } }] };
    });
    const end = await harness.prompt(session.id, 'What codename did I give?');
    stop();
    expect(end.type).toBe('session.execution.succeeded');

    const asked = harness.model.requests.filter(
      request => request.tools.length > 0 && request.user.at(-1)?.includes('What codename did I give?'),
    );
    expect(asked[0]!.tools).toContain('recall');
    expect(asked[0]!.system.join('\n')).toContain('The recall tool is limited to the current conversation thread.');
    expect(range).toBeDefined();
    const result = toolResults(asked.at(-1)!).at(-1)!;
    expect(result).toContain('Read the build notes, codename OSPREY.');
    expect(result).toContain(`[${range![0]}]`);
    expect(result).toContain(`"cursor":"${range![1]}"`);
    expect(result).toContain('"hasPrevPage":false');

    const runtime = sharedRuntime()?.runtime as unknown as {
      engine(id: string): { settled(o: object): Promise<void> };
    };
    await runtime.engine(session.id).settled({ threadId: session.id });
  });

  // Each location has its own copy of the plugin module; only the first opened the database.
  test('recall reads messages in a second location', async () => {
    await harness.plugin('recall', 'mastra-om');
    const session = await harness.session('second');
    await harness.plugin('second', 'mastra-om');
    let read: string | undefined;
    const stop = harness.model.script(request => {
      if (request.tools.length === 0 || !request.user.at(-1)?.includes('Read back my request, codename HERON.')) {
        return undefined;
      }
      if (request.messages.at(-1)?.role === 'tool') {
        read = toolResults(request).at(-1);
        return { text: 'Done.' };
      }
      return { toolCalls: [{ name: 'recall', input: { mode: 'messages', anchor: 'end', limit: 5 } }] };
    });
    const end = await harness.prompt(session.id, 'Read back my request, codename HERON.');
    stop();

    expect(end.type).toBe('session.execution.succeeded');
    expect(read).toContain('Read back my request, codename HERON.');
    expect(read).toContain('"detail":"low"');
  });

  test('a search call is rejected by OpenCode against the schema and the turn goes on', async () => {
    const session = await harness.session('search');
    await harness.plugin('search', 'mastra-om');
    let rejected: string | undefined;
    const stop = harness.model.script(request => {
      if (request.tools.length === 0 || !request.user.at(-1)?.includes('Search your memory.')) return undefined;
      if (request.messages.at(-1)?.role === 'tool') {
        rejected = toolResults(request).at(-1);
        return { text: 'Search is not available.' };
      }
      return { toolCalls: [{ name: 'recall', input: { mode: 'search', query: 'build' } }] };
    });
    const end = await harness.prompt(session.id, 'Search your memory.');
    stop();

    expect(end.type).toBe('session.execution.succeeded');
    const message = (JSON.parse(rejected!) as { error: { message: string } }).error.message;
    expect(message).toContain('Invalid arguments for tool "recall"');
    expect(message).toContain('- mode: Expected "messages" | "threads"');
  });
});
