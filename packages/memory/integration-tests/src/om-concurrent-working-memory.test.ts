import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APICallError } from '@internal/ai-sdk-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { Memory, Extractor, WorkingMemoryExtractor, summarizeConversation } from '@mastra/memory';
import { PostgresStore } from '@mastra/pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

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

const pgConnectionString = process.env.DB_URL || 'postgres://postgres:password@localhost:5434/mastra';

const stores = [
  {
    name: 'InMemory',
    async open() {
      return { store: new InMemoryStore(), close: async () => {} };
    },
  },
  {
    name: 'LibSQL',
    async open() {
      const directory = await mkdtemp(join(tmpdir(), 'om-concurrent-'));
      const store = new LibSQLStore({ id: 'om-concurrent', url: `file:${join(directory, 'memory.db')}` });
      return { store, close: async () => rm(directory, { recursive: true, force: true }) };
    },
  },
  {
    name: 'Postgres',
    async open() {
      const schemaName = `om_concurrent_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const store = new PostgresStore({
        id: 'om-concurrent-pg',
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

describe.each(stores)('resource working memory ($name)', ({ open }) => {
  let storage: InMemoryStore | LibSQLStore | PostgresStore;
  let cleanup: () => Promise<unknown>;
  beforeAll(async () => {
    const opened = await open();
    storage = opened.store;
    cleanup = opened.close;
    await storage.init();
  });
  afterAll(() => cleanup());
  it.each([2, 3])('retains distinct Markdown updates and runs hooks once across %i chats', async n => {
    const resourceId = crypto.randomUUID();
    const ids = Array.from({ length: n }, (_, i) => `${resourceId}-${i}`);
    const hooks: string[] = [];
    const groups: string[][] = [];
    const model = new MockLanguageModelV2({
      doStream: async o => {
        const prompt = JSON.stringify(o.prompt);
        const group = ids.filter(id => prompt.includes(`FACT-${id}`));
        groups.push(group);
        const prior = ids.filter(id => prompt.includes(`saved-${id}`));
        return streamText(
          '<observations>\n' +
            group
              .map(
                id =>
                  `<thread id="${id}">\n* noted\n<mood>ok</mood>\n<working-memory>${[...prior, id].map(k => 'saved-' + k).join(' ')}</working-memory>\n</thread>`,
              )
              .join('\n') +
            '\n</observations>',
        );
      },
    });
    const memory = new Memory({
      storage,
      options: {
        workingMemory: { enabled: true },
        observationalMemory: {
          scope: 'resource',
          observation: {
            model,
            manageWorkingMemory: true,
            bufferTokens: false,
            extract: [
              new Extractor({
                name: 'mood',
                instructions: 'mood',
                onExtracted: async ({ threadId }) => {
                  hooks.push(threadId);
                },
              }),
            ],
          },
          reflection: { model },
        },
      },
    });
    for (const threadId of ids) {
      await memory.createThread({ threadId, resourceId });
      await memory.saveMessages({
        messages: [
          {
            id: crypto.randomUUID(),
            threadId,
            resourceId,
            role: 'user',
            type: 'v2',
            createdAt: new Date(),
            content: { format: 2, parts: [{ type: 'text', text: `FACT-${threadId}` }] },
          },
        ],
      });
    }
    const opts = { threadId: ids[0]!, resourceId };
    await memory.updateWorkingMemory({ ...opts, workingMemory: 'seed' });
    expect((await (await memory.omEngine)!.observe({ ...opts, force: true })).observed).toBe(true);
    expect(hooks.sort()).toEqual([...ids].sort());
    expect(groups.map(g => g.length)).toEqual([n, ...ids.slice(1).map(() => 1)]);
    const text = await memory.getWorkingMemory(opts);
    for (const id of ids) expect(text).toContain(`saved-${id}`);
  });
  it.each(['summary', 'reflection'])('keeps the %s when a Markdown save conflicts', async mode => {
    const threadId = crypto.randomUUID(),
      resourceId = crypto.randomUUID();
    const opts = { threadId, resourceId };
    const model = new MockLanguageModelV2({
      doStream: async () => {
        await memory.updateWorkingMemory({ ...opts, workingMemory: 'newer' });
        return streamText('<observations>\n* note\n</observations>\n<working-memory>stale</working-memory>');
      },
    });
    const extract = [new WorkingMemoryExtractor()];
    const memory: Memory = new Memory({
      storage,
      options: {
        workingMemory: { enabled: true },
        observationalMemory: { observation: { model }, reflection: { model, extract } },
      },
    });
    await memory.createThread(opts);
    await memory.updateWorkingMemory({ ...opts, workingMemory: 'seed' });
    const result =
      mode === 'summary'
        ? await summarizeConversation({
            ...opts,
            model,
            memory,
            extract,
            messages: [
              {
                ...opts,
                id: crypto.randomUUID(),
                role: 'user',
                type: 'v2',
                createdAt: new Date(),
                content: { format: 2, parts: [{ type: 'text', text: 'budget' }] },
              },
            ],
          })
        : await (await memory.omEngine)!.reflector.call('* old note', undefined, {
            ...opts,
            cycleId: 'c',
            recordId: 'r',
            startedAt: new Date().toISOString(),
          });
    expect('summary' in result ? result.summary : result.observations).toContain('note');
    expect(result.extractionFailures).toEqual([
      expect.objectContaining({ slug: 'working-memory', error: expect.stringContaining('changed') }),
    ]);
    expect(await memory.getWorkingMemory(opts)).toBe('newer');
  });
  async function setup(
    schema: boolean,
    conflict: (prompt: string) => Promise<string>,
    overflow = false,
    scope: 'thread' | 'resource' = 'thread',
    buffer: boolean | 'block' = false,
  ) {
    const resourceId = crypto.randomUUID(),
      threadId = `${resourceId}-A`;
    const observer = new MockLanguageModelV2({
      doStream: async o => {
        const prompt = o.prompt
          .map(m =>
            typeof m.content === 'string' ? m.content : m.content.map(p => ('text' in p ? p.text : '')).join(''),
          )
          .join('\n');
        const note = '<observations>Customer supplied a budget.</observations>';
        if (schema)
          return streamText(
            prompt.includes('Extract structured data from the observations')
              ? JSON.stringify({ 'working-memory': JSON.parse(await conflict(prompt)) })
              : note,
          );
        const text = await conflict(prompt);
        const output = `${note}\n<working-memory>${text}</working-memory>`;
        return streamText(scope === 'thread' ? output : `<thread id="${threadId}">${output}</thread>`);
      },
    });
    const memory = new Memory({
      storage,
      options: {
        workingMemory: schema
          ? {
              enabled: true,
              schema: z.object({
                seed: z.string().optional(),
                tone: z.string().optional(),
                budget: z.string().optional(),
              }),
            }
          : { enabled: true },
        observationalMemory: {
          scope,
          observation: {
            model: observer,
            manageWorkingMemory: true,
            messageTokens: overflow ? 100000 : buffer === true ? 2000 : 100,
            bufferTokens: buffer ? 0.1 : false,
            ...(buffer === 'block' ? { blockAfter: 1.1 } : {}),
          },
          reflection: { model: observer, observationTokens: 40000 },
        },
      },
    });
    let reject = overflow;
    let recovering = false;
    const actor = new MockLanguageModelV2({
      doStream: async () => {
        if (reject) {
          if (recovering) reject = false;
          throw new APICallError({
            message: 'prompt is too long: 210345 tokens > 200000 maximum',
            url: 'https://api.example.com/v1/messages',
            requestBodyValues: {},
            statusCode: 400,
          });
        }
        return streamText('OK');
      },
    });
    const agent = new Agent({ id: 'actor', name: 'actor', instructions: 'Reply', model: actor, memory });
    for (const id of [threadId, `${resourceId}-B`]) await memory.createThread({ resourceId, threadId: id });
    const save = (workingMemory: string) =>
      memory.updateWorkingMemory({ threadId: `${resourceId}-B`, resourceId, workingMemory });
    await save(schema ? '{"seed":"existing"}' : 'existing');
    return {
      save,
      read: () => memory.getWorkingMemory({ threadId, resourceId }),
      record: async () => (await storage.getStore('memory'))!.getObservationalMemory(threadId, resourceId),
      recover() {
        recovering = true;
      },
      async run(secondThread = false) {
        const st = await agent.stream(
          (secondThread ? 'FORMAL123 ' : recovering ? 'NEXT ' : 'BUDGET5000 ') + 'word '.repeat(800),
          {
            memory: { thread: secondThread ? `${resourceId}-B` : threadId, resource: resourceId },
          },
        );
        await st.consumeStream();
        await memory.settled();
        if (st.error) throw st.error;
        return st.text;
      },
    };
  }
  for (const concurrent of [false, true]) {
    it.each(['{"seed":null}', '{"seed":null,"budget":null}', '{}'])(
      `keeps resource memory when validation leaves no fields: %s (concurrent: ${concurrent})`,
      async output => {
        const initial = { seed: 'existing', budget: '5000' };
        const latest = concurrent ? { ...initial, tone: 'formal' } : initial;
        let extracted = false;
        const ctx = await setup(true, async () => {
          extracted = true;
          if (concurrent) await ctx.save(JSON.stringify(latest));
          return output;
        });
        await ctx.save(JSON.stringify(initial));
        await ctx.run();
        expect(extracted).toBe(true);
        expect(JSON.parse((await ctx.read())!)).toEqual(latest);
      },
    );
  }
  it.each([true, false])('saves a single observation unchanged (schema: %s)', async schema => {
    const expected = schema ? '{"seed":"existing","budget":"5000"}' : 'existing budget';
    const ctx = await setup(schema, async () => expected);
    await ctx.run();
    expect(await ctx.read()).toBe(expected);
  });
  it.each([true, false])('retains both overlapping Agent observations (schema: %s)', async schema => {
    let release!: () => void;
    const bothStarted = new Promise<void>(resolve => {
      release = resolve;
    });
    let calls = 0;
    const ctx = await setup(schema, async prompt => {
      if (++calls === 2) release();
      await bothStarted;
      const tone = prompt.includes('FORMAL123');
      if (schema) return JSON.stringify({ seed: 'existing', ...(tone ? { tone: 'formal' } : { budget: '5000' }) });
      return [
        'existing',
        ...(tone || prompt.includes('existing formal') ? ['formal'] : []),
        ...(!tone || prompt.includes('existing budget') ? ['budget'] : []),
      ].join(' ');
    });
    await Promise.all([ctx.run(), ctx.run(true)]);
    const saved = await ctx.read();
    expect(saved).toContain('formal');
    expect(saved).toContain(schema ? '5000' : 'budget');
    expect(calls).toBe(schema ? 2 : 3);
  });
  it('does not restore fields another thread deleted', async () => {
    const ctx = await setup(true, async () => {
      await ctx.save('{}');
      return '{"seed":"existing","budget":"5000"}';
    });
    await ctx.run();
    expect(JSON.parse((await ctx.read())!)).toEqual({ budget: '5000' });
  });
  it('accepts the same Markdown text written while the retry runs', async () => {
    let calls = 0;
    const ctx = await setup(false, async () => {
      await ctx.save(++calls === 1 ? 'formal' : 'formal budget');
      return calls === 1 ? 'budget' : 'formal budget';
    });
    await ctx.run();
    expect(calls).toBe(2);
    expect((await ctx.record())?.lastObservedAt).toBeTruthy();
  });
  it.each([
    ['{"seed":"existing","budget":"5000"}', { seed: 'existing', tone: 'formal', budget: '5000' }],
    ['{"budget":"5000"}', { tone: 'formal', budget: '5000' }],
    ['{"seed":null}', { seed: 'existing', tone: 'formal' }],
    ['{}', { seed: 'existing', tone: 'formal' }],
    ['null', { seed: 'existing', tone: 'formal' }],
    ['{"tone":"casual"}', { tone: 'casual' }],
  ] as const)('merges only changed JSON fields: %s', async (output, expected) => {
    const ctx = await setup(true, async () => {
      await ctx.save('{"seed":"existing","tone":"formal"}');
      return output;
    });
    await ctx.run();
    expect(JSON.parse((await ctx.read())!)).toEqual(expected);
  });
  it.each(['thread', 'resource', 'buffer'] as const)('retries Markdown against fresh text (%s)', async mode => {
    let calls = 0;
    const ctx = await setup(
      false,
      async prompt => {
        if (++calls === 1) await ctx.save('existing formal');
        return prompt.includes('existing formal') ? 'existing formal budget' : 'existing budget';
      },
      false,
      mode === 'resource' ? 'resource' : 'thread',
      mode === 'buffer',
    );
    await ctx.run();
    expect(await ctx.read()).toBe('existing formal budget');
    expect(calls).toBe(2);
  });
  it.each([false, true])('leaves messages pending after two conflicts (overflow: %s)', async overflow => {
    let calls = 0;
    const ctx = await setup(
      false,
      async prompt => {
        if (++calls <= 2) await ctx.save('formal ' + calls);
        return prompt.includes('BUDGET5000') && prompt.includes('formal 2') ? 'formal 2 budget' : 'stale budget';
      },
      overflow,
      'thread',
      overflow ? false : 'block',
    );
    if (overflow) await expect(ctx.run()).rejects.toThrow(/prompt is too long/);
    else expect(await ctx.run()).toBe('OK');
    expect(calls).toBe(2);
    expect(await ctx.read()).toBe('formal 2');
    const pending = await ctx.record();
    expect(pending?.lastObservedAt).toBeFalsy();
    expect(pending?.observedMessageIds ?? []).toHaveLength(0);
    ctx.recover();
    await ctx.run();
    expect(await ctx.read()).toBe('formal 2 budget');
  });
});
