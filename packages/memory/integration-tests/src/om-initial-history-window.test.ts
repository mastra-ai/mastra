import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { PostgresStore } from '@mastra/pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const FILLER =
  'The customer described the warehouse inventory, the delivery schedule, the billing contact and the open support tickets in detail.';

function streamText(text: string) {
  return {
    stream: convertArrayToReadableStream([
      { type: 'stream-start' as const, warnings: [] },
      { type: 'text-start' as const, id: 't' },
      { type: 'text-delta' as const, id: 't', delta: text },
      { type: 'text-end' as const, id: 't' },
      {
        type: 'finish' as const,
        finishReason: 'stop' as const,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      },
    ]),
  };
}

function recordingModel(prompts: string[], reply: string | ((prompt: string) => string)) {
  const textFor = (prompt: string) => (typeof reply === 'string' ? reply : reply(prompt));
  return new MockLanguageModelV2({
    doGenerate: async options => {
      const prompt = JSON.stringify(options.prompt);
      prompts.push(prompt);
      return {
        content: [{ type: 'text', text: textFor(prompt) }],
        finishReason: 'stop',
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
      };
    },
    doStream: async options => {
      const prompt = JSON.stringify(options.prompt);
      prompts.push(prompt);
      return streamText(textFor(prompt));
    },
  });
}

function historyRows(threadId: string, resourceId: string, count: number, label: string, start = Date.UTC(2026, 0, 1)) {
  return Array.from(
    { length: count },
    (_, index): MastraDBMessage => ({
      id: `${label}-${String(index).padStart(3, '0')}`,
      threadId,
      resourceId,
      role: index % 2 === 0 ? 'user' : 'assistant',
      createdAt: new Date(start + index * 1000),
      content: {
        format: 2,
        parts: [{ type: 'text', text: `${label} fact ${String(index).padStart(3, '0')}. ${FILLER}` }],
      },
    }),
  );
}

const pgConnectionString = process.env.DB_URL || 'postgres://postgres:password@localhost:5434/mastra';

const stores = [
  {
    name: 'LibSQL',
    async open() {
      const directory = await mkdtemp(join(tmpdir(), 'om-initial-history-'));
      const store = new LibSQLStore({ id: 'om-initial-history', url: `file:${join(directory, 'memory.db')}` });
      return { store, close: async () => rm(directory, { recursive: true, force: true }) };
    },
  },
  {
    name: 'Postgres',
    async open() {
      const schemaName = `om_window_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const store = new PostgresStore({
        id: 'om-initial-history-pg',
        connectionString: pgConnectionString,
        schemaName,
      });
      await store.init();
      return {
        store,
        close: async () => {
          await store.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
          await store.close();
        },
      };
    },
  },
];

describe.each(stores)('Observational Memory on a long thread that has never been observed ($name)', ({ open }) => {
  let storage: LibSQLStore | PostgresStore;
  let cleanup: () => Promise<unknown>;

  beforeEach(async () => {
    const opened = await open();
    storage = opened.store;
    cleanup = opened.close;
  });

  afterEach(async () => {
    if (storage instanceof LibSQLStore) await storage.close();
    await cleanup();
  });

  // Write through the store so each row keeps its own createdAt.
  async function seed(rows: MastraDBMessage[]) {
    await (await storage.getStore('memory'))!.saveMessages({ messages: rows });
  }

  function createMemory(observerPrompts: string[], scope: 'thread' | 'resource' = 'thread') {
    const observation = 'Date: Jan 1, 2026\n- Recent history observed.';
    // A resource-scoped Observer answers with one <thread> block per thread it was shown.
    const observer = recordingModel(observerPrompts, prompt => {
      const threadIds = [...new Set([...prompt.matchAll(/<thread id=\\"([^\\"]+)\\">/g)].map(match => match[1]))];
      if (scope === 'thread' || threadIds.length === 0) return `<observations>${observation}</observations>`;
      return `<observations>${threadIds.map(id => `<thread id="${id}">\n${observation}\n</thread>`).join('\n')}</observations>`;
    });
    return new Memory({
      storage,
      options: {
        semanticRecall: false,
        generateTitle: false,
        workingMemory: { enabled: false },
        observationalMemory: {
          scope,
          observation: { model: observer, messageTokens: 2_000, bufferTokens: false },
          reflection: { model: observer, observationTokens: 100_000 },
        },
      },
    });
  }

  it('reads only the newest window into the first turn and observes it, then leaves older history out', async () => {
    const observerPrompts: string[] = [];
    const memory = createMemory(observerPrompts);
    const threadId = 'long-thread';
    const resourceId = 'long-resource';
    await memory.createThread({ threadId, resourceId, title: 'Long thread' });
    const rows = historyRows(threadId, resourceId, 300, 'History');
    await seed(rows);

    const mainPrompts: string[] = [];
    const agent = new Agent({
      id: 'om-initial-history-agent',
      name: 'om-initial-history-agent',
      instructions: 'Answer briefly.',
      model: recordingModel(mainPrompts, 'Noted.'),
      memory,
    });

    await agent.generate('What should we do next?', { memory: { thread: threadId, resource: resourceId } });

    // The newest window reaches the observation threshold, so the first turn observes it
    // before the model call and the model sees the observations instead of the raw window.
    expect(observerPrompts).toHaveLength(1);
    expect(observerPrompts[0]).toContain('History fact 299.');
    expect(observerPrompts[0]).not.toContain('History fact 000.');
    const windowRows = rows.filter(row => observerPrompts[0]!.includes(`History fact ${row.id.slice(-3)}.`));
    expect(windowRows.length).toBeGreaterThan(5);
    expect(windowRows.length).toBeLessThan(100);
    expect(windowRows.map(row => row.id)).toEqual(rows.slice(-windowRows.length).map(row => row.id));

    expect(mainPrompts[0]).toContain('Recent history observed.');
    expect(mainPrompts[0]).not.toContain('History fact 000.');

    const record = await (await memory.omEngine)!.getRecord(threadId, resourceId);
    expect(record?.lastObservedAt).toBeDefined();
    expect(new Date(record!.lastObservedAt!).getTime()).toBeGreaterThanOrEqual(rows.at(-1)!.createdAt.getTime());
    expect(record?.metadata?.observationHistory).toBeUndefined();

    await agent.generate('And after that?', { memory: { thread: threadId, resource: resourceId } });
    const secondPrompt = mainPrompts.at(-1)!;
    expect(secondPrompt).toContain('Recent history observed.');
    expect(secondPrompt).not.toContain('History fact 000.');
    expect(secondPrompt).not.toContain('History fact 299.');
  });

  it('observes only the newest window when observe() loads the thread from storage', async () => {
    const observerPrompts: string[] = [];
    const memory = createMemory(observerPrompts);
    const threadId = 'stored-thread';
    const resourceId = 'stored-resource';
    await memory.createThread({ threadId, resourceId, title: 'Stored thread' });
    const rows = historyRows(threadId, resourceId, 300, 'Stored');
    await seed(rows);

    const om = (await memory.omEngine)!;
    const result = await om.observe({ threadId, resourceId });

    expect(result.observed).toBe(true);
    expect(observerPrompts).toHaveLength(1);
    expect(observerPrompts[0]).toContain('Stored fact 299.');
    expect(observerPrompts[0]).not.toContain('Stored fact 000.');
    const observed = new Set(result.record.observedMessageIds);
    expect(observed.size).toBeGreaterThan(5);
    expect(observed.size).toBeLessThan(100);
    expect([...observed].sort()).toEqual(rows.slice(-observed.size).map(row => row.id));

    const context = await memory.getContext({ threadId, resourceId });
    expect(context.messages.filter(message => message.role !== 'system')).toHaveLength(0);
  });

  it('bounds the first read across every thread of a resource', async () => {
    const observerPrompts: string[] = [];
    const memory = createMemory(observerPrompts, 'resource');
    const resourceId = 'shared-resource';
    await memory.createThread({ threadId: 'older-thread', resourceId, title: 'Older' });
    await memory.createThread({ threadId: 'newer-thread', resourceId, title: 'Newer' });
    const older = historyRows('older-thread', resourceId, 150, 'Older');
    const newer = historyRows('newer-thread', resourceId, 150, 'Newer', Date.UTC(2026, 1, 1));
    await seed([...older, ...newer]);

    const context = await memory.getContext({ threadId: 'newer-thread', resourceId });
    const contextText = JSON.stringify(context.messages);
    expect(contextText).toContain('Newer fact 149.');
    expect(contextText).not.toContain('Older fact 000.');
    expect(context.messages.length).toBeLessThan(100);

    const result = await (await memory.omEngine)!.observe({ threadId: 'newer-thread', resourceId });
    expect(result.observed).toBe(true);
    const prompt = observerPrompts.join('\n');
    expect(prompt).toContain('Newer fact 149.');
    expect(prompt).not.toContain('Older fact 000.');
    expect(prompt).not.toContain('Newer fact 000.');
  });

  it('reads a bounded window without duplicates when every message has the same timestamp', async () => {
    const observerPrompts: string[] = [];
    const memory = createMemory(observerPrompts);
    const threadId = 'tied-thread';
    const resourceId = 'tied-resource';
    await memory.createThread({ threadId, resourceId, title: 'Tied thread' });
    const tied = new Date(Date.UTC(2026, 0, 1));
    const rows = historyRows(threadId, resourceId, 300, 'Tied').map(row => ({ ...row, createdAt: tied }));
    await seed(rows);

    const om = (await memory.omEngine)!;
    const result = await om.observe({ threadId, resourceId });

    expect(result.observed).toBe(true);
    expect(observerPrompts).toHaveLength(1);
    const observedIds = result.record.observedMessageIds ?? [];
    expect(new Set(observedIds).size).toBe(observedIds.length);
    expect(observedIds.length).toBeGreaterThan(5);
    expect(observedIds.length).toBeLessThan(100);
    const promptFacts = observerPrompts[0]!.match(/Tied fact \d{3}\./g) ?? [];
    expect(new Set(promptFacts).size).toBe(promptFacts.length);
    expect(promptFacts).toHaveLength(observedIds.length);
  });

  it('keeps reading older pages when a stored system message shortens the newest page', async () => {
    const observerPrompts: string[] = [];
    const memory = createMemory(observerPrompts);
    const threadId = 'system-row-thread';
    const resourceId = 'system-row-resource';
    await memory.createThread({ threadId, resourceId, title: 'System row thread' });
    const rows = historyRows(threadId, resourceId, 300, 'Paged');
    for (let index = 280; index < 290; index++) rows[index] = { ...rows[index]!, role: 'system' };
    await seed(rows);

    const result = await (await memory.omEngine)!.observe({ threadId, resourceId });

    // The newest window needs more than one 50-row page; a short normalized page is not the end.
    expect(result.observed).toBe(true);
    expect(observerPrompts[0]).toContain('Paged fact 299.');
    expect(observerPrompts[0]).toContain('Paged fact 245.');
    expect(observerPrompts[0]).not.toContain('Paged fact 285.');
  });
});
