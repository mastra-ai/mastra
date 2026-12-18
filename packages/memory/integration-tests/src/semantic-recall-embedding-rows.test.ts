/**
 * Ported from validation harness case T42 (semantic-recall).
 *
 * Durable and evented runs used to write two or three vector rows per message: the SemanticRecall
 * output processor keyed rows by message id, then the save queue re-embedded the same messages
 * through Memory.saveMessages under random ids. These tests run plain, durable and evented agents
 * against a real LibSQL vector index and check the index after each run.
 */
import { randomUUID } from 'node:crypto';
import { createOpenAI } from '@ai-sdk/openai-v5';
import { LLMock } from '@copilotkit/aimock';
import { Agent } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { createDurableAgent, createEventedAgent } from '@mastra/core/agent/durable';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore, LibSQLVector } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const FACT = 'the code word is ZEBRA-7731';
const OTHER = 'the color is GIRAFFE-blue';
const FILLER = 3;
const CUSTOM_INDEX = 'custom_recall_index';

// Same keyword embedder as the harness: similarity depends only on the keyword, so recall is
// deterministic without a provider.
const axis = (text: string) =>
  /ZEBRA/i.test(text) ? [1, 0, 0, 0] : /GIRAFFE/i.test(text) ? [0, 1, 0, 0] : [0, 0, 1, 0];

/**
 * The keyword embedder as an AI SDK v2 model. Records every embedded text, can be told to fail,
 * and can declare an input window through `maxInputTokens`.
 */
function keywordEmbedder({ maxInputTokens }: { maxInputTokens?: number } = {}) {
  const embedded: string[] = [];
  let failing = false;
  return {
    embedded,
    fail: (value: boolean) => {
      failing = value;
    },
    model: {
      specificationVersion: 'v2' as const,
      provider: 'keyword',
      modelId: 'keyword-embedding',
      maxEmbeddingsPerCall: 128,
      supportsParallelCalls: true,
      ...(maxInputTokens ? { maxInputTokens } : {}),
      async doEmbed({ values }: { values: string[] }) {
        if (failing) throw new Error('embedder unavailable');
        embedded.push(...values);
        return { embeddings: values.map(axis) };
      },
    },
  };
}

/**
 * A LibSQL vector store that counts how often each row id is written, per index. `:memory:`
 * makes LibSQL score every row exactly; its indexed file-backed search is approximate and can
 * miss the best row in a large index, which is a separate concern.
 */
function countingVector() {
  const vector = new LibSQLVector({ id: randomUUID(), url: ':memory:' });
  const writes = new Map<string, number>();
  const upsert = vector.upsert.bind(vector);
  vector.upsert = (async (args: Parameters<LibSQLVector['upsert']>[0]) => {
    for (const id of args.ids ?? []) {
      const key = `${args.indexName}/${id}`;
      writes.set(key, (writes.get(key) ?? 0) + 1);
    }
    return upsert(args);
  }) as LibSQLVector['upsert'];
  return { vector, writes };
}

/** Every row in an index, read with a vector that scores all rows equally. */
async function readRows(vector: LibSQLVector, indexName?: string) {
  const name = indexName ?? (await vector.listIndexes())[0];
  if (!name) return [];
  return vector.query({ indexName: name, queryVector: [0.5, 0.5, 0.5, 0.5], topK: 1000 });
}

let llm: LLMock;
beforeAll(async () => {
  llm = new LLMock({ port: 0 });
  await llm.start();
});
afterAll(async () => {
  await llm.stop();
});

describe.each(['plain', 'durable', 'evented'] as const)('Semantic recall rows on %s', engine => {
  it.each(['thread', 'resource', 'custom-index'] as const)(
    'writes each message once and recalls the fact once (%s)',
    async variant => {
      const scope = variant === 'resource' ? 'resource' : 'thread';
      const storage = new LibSQLStore({ id: randomUUID(), url: ':memory:' });
      const { vector, writes } = countingVector();
      const embedder = keywordEmbedder();
      const memory = new Memory({
        storage,
        vector,
        embedder: embedder.model,
        options: {
          lastMessages: 2,
          semanticRecall: {
            topK: 1,
            messageRange: 0,
            scope,
            ...(variant === 'custom-index' ? { indexName: CUSTOM_INDEX } : {}),
          },
          generateTitle: false,
          workingMemory: { enabled: false },
        },
      });
      const base = new Agent({
        id: randomUUID(),
        name: 'Recall',
        instructions: 'Answer briefly.',
        memory,
        model: createOpenAI({ apiKey: 'test-key', baseURL: `${llm.url}/v1` }).chat('gpt-4o'),
      });
      const agent =
        engine === 'plain'
          ? base
          : engine === 'durable'
            ? createDurableAgent({ agent: base })
            : createEventedAgent({ agent: base });
      const mastra = new Mastra({ agents: { agent }, storage, logger: false });

      const resource = randomUUID();
      const threadA = randomUUID();
      const threadB = randomUUID();
      const turn = async (prompt: string, thread: string, reply: string) => {
        llm.clearFixtures();
        llm.clearRequests();
        llm.on({ endpoint: 'chat' }, { content: reply });
        const result = await agent.stream(prompt, { memory: { thread, resource } });
        const output = 'output' in result ? result.output : result;
        await output.consumeStream();
        if ('cleanup' in result) result.cleanup();
        return llm.getRequests();
      };

      try {
        await turn(FACT, threadA, 'noted');
        await turn(OTHER, threadA, 'noted');
        for (let i = 1; i <= FILLER; i++) await turn(`filler ${i}`, threadA, 'noted');
        const askThread = scope === 'resource' ? threadB : threadA;
        const requests = await turn('what was the code word ZEBRA?', askThread, 'answered');

        const store = (await storage.getStore('memory'))!;
        const persisted = [
          ...(await store.listMessages({ threadId: threadA, perPage: false })).messages,
          ...(scope === 'resource' ? (await store.listMessages({ threadId: threadB, perPage: false })).messages : []),
        ];
        // The index the processor recalls from: a custom one when set.
        const rows = await readRows(vector, variant === 'custom-index' ? CUSTOM_INDEX : undefined);

        // One row per persisted message, keyed by the message id.
        expect(rows.map(row => row.id).sort()).toEqual(persisted.map(message => message.id).sort());
        expect(rows.every(row => row.id === row.metadata?.message_id)).toBe(true);

        // The second writer skips what the first one embedded, so no row is written twice.
        expect([...writes.entries()].filter(([, count]) => count > 1)).toEqual([]);

        const prompt = JSON.stringify(requests.at(-1)!.body);
        expect(prompt.match(/ZEBRA-7731/g)).toHaveLength(1);
        expect(prompt).not.toContain('GIRAFFE-blue');
      } finally {
        await mastra.shutdown?.({ drainTimeout: 1000 });
      }
    },
  );
});

describe.each(['plain', 'durable'] as const)('Semantic recall embedder failure on %s', engine => {
  // The processor logs a failed message and keeps the others. Durable runs embed it again in the
  // finalize flush; plain runs have no flush after the processors, so the message stays unembedded.
  it(
    engine === 'plain'
      ? 'still writes the other messages when one embedding call fails'
      : 'embeds a message in the finalize flush when the processor failed to',
    async () => {
      const storage = new LibSQLStore({ id: randomUUID(), url: ':memory:' });
      const { vector } = countingVector();
      const embedder = keywordEmbedder();
      const doEmbed = embedder.model.doEmbed;
      // A reply text no other test embeds, so the process-wide embedding cache can't serve it.
      const reply = `noted ${randomUUID()}`;
      let failed = false;
      embedder.model.doEmbed = async args => {
        if (!failed && args.values.includes(reply)) {
          failed = true;
          throw new Error('rate limited');
        }
        return doEmbed(args);
      };
      const memory = new Memory({
        storage,
        vector,
        embedder: embedder.model,
        options: { lastMessages: 2, semanticRecall: { topK: 1, messageRange: 0 }, generateTitle: false },
      });
      const base = new Agent({
        id: randomUUID(),
        name: 'Recall',
        instructions: 'Answer briefly.',
        memory,
        model: createOpenAI({ apiKey: 'test-key', baseURL: `${llm.url}/v1` }).chat('gpt-4o'),
      });
      const agent = engine === 'plain' ? base : createDurableAgent({ agent: base });
      const mastra = new Mastra({ agents: { agent }, storage, logger: false });
      llm.clearFixtures();
      llm.on({ endpoint: 'chat' }, { content: reply });
      const thread = randomUUID();

      try {
        const result = await agent.stream(FACT, { memory: { thread, resource: randomUUID() } });
        const output = 'output' in result ? result.output : result;
        await output.consumeStream();
        if ('cleanup' in result) result.cleanup();

        const { messages } = await (await storage.getStore('memory'))!.listMessages({
          threadId: thread,
          perPage: false,
        });
        const rowIds = (await readRows(vector)).map(row => row.id);
        const userMessage = messages.find(message => message.role === 'user')!;
        const replyMessage = messages.find(message => message.role === 'assistant')!;

        expect(failed).toBe(true);
        expect(rowIds).toContain(userMessage.id);
        if (engine === 'plain') expect(rowIds).not.toContain(replyMessage.id);
        else expect(rowIds).toContain(replyMessage.id);
      } finally {
        await mastra.shutdown?.({ drainTimeout: 1000 });
      }
    },
  );
});

describe('Memory message rows', () => {
  /** A Memory with semantic recall on a fresh thread, plus a factory for user messages on it. */
  async function setup({ maxChunkChars, maxInputTokens }: { maxChunkChars?: number; maxInputTokens?: number } = {}) {
    const storage = new LibSQLStore({ id: randomUUID(), url: ':memory:' });
    const { vector, writes } = countingVector();
    const embedder = keywordEmbedder({ maxInputTokens });
    const memory = new Memory({
      storage,
      vector,
      embedder: embedder.model,
      options: {
        semanticRecall: { topK: 1, messageRange: 0, ...(maxChunkChars ? { maxChunkChars } : {}) },
        generateTitle: false,
      },
    });
    const threadId = randomUUID();
    const resourceId = randomUUID();
    await memory.createThread({ threadId, resourceId });
    const message = (text: string, id = randomUUID()) => ({
      id,
      threadId,
      resourceId,
      role: 'user' as const,
      createdAt: new Date(),
      content: { format: 2 as const, parts: [{ type: 'text' as const, text }] },
    });
    /** An assistant message whose only content is a tool call, in the canonical part shape. */
    const toolMessage = (toolName: string, args: unknown, result: unknown, id = randomUUID()) => ({
      id,
      threadId,
      resourceId,
      role: 'assistant' as const,
      createdAt: new Date(),
      content: {
        format: 2 as const,
        parts: [
          {
            type: 'tool-invocation' as const,
            toolInvocation: { state: 'result' as const, toolCallId: `call-${id}`, toolName, args, result },
          },
        ],
      },
    });
    /** An assistant message with text and a legacy `toolInvocations` array, as older callers saved. */
    const legacyToolMessage = (
      text: string,
      toolInvocations: NonNullable<MastraDBMessage['content']['toolInvocations']>,
      id = randomUUID(),
    ) => ({
      id,
      threadId,
      resourceId,
      role: 'assistant' as const,
      createdAt: new Date(),
      content: { format: 2 as const, parts: [{ type: 'text' as const, text }], toolInvocations },
    });
    return { memory, storage, vector, writes, embedder, message, toolMessage, legacyToolMessage, threadId, resourceId };
  }

  it('writes one row per chunk and replaces them when the message is saved again', async () => {
    const { memory, vector, message } = await setup({ maxChunkChars: 40 });
    const long = message('zebra stripes '.repeat(20).trim());

    await memory.saveMessages({ messages: [long] });
    const first = await readRows(vector);
    await memory.saveMessages({ messages: [long] });
    const second = await readRows(vector);

    expect(first.length).toBeGreaterThan(1);
    expect(first.map(row => row.id)).toContain(long.id);
    expect(first.every(row => row.metadata?.message_id === long.id)).toBe(true);
    expect(second.map(row => row.id).sort()).toEqual(first.map(row => row.id).sort());
  });

  it("skips messages already in the run's embedded-messages record", async () => {
    const { memory, writes, embedder, message } = await setup();
    const embeddedMessages = new Map<string, string>();
    const saved = message('the code word is ZEBRA-7731');

    await memory.saveMessages({ messages: [saved], embeddedMessages });
    await memory.saveMessages({ messages: [saved], embeddedMessages });

    expect([...writes.values()]).toEqual([1]);
    expect(embedder.embedded.filter(text => text.includes('ZEBRA-7731'))).toHaveLength(1);
  });

  it('sizes chunks from the embedder input limit when maxChunkChars is not set', async () => {
    const { memory, vector, embedder, message } = await setup({ maxInputTokens: 512 });
    const long = message('word '.repeat(1000).trim());

    await memory.saveMessages({ messages: [long] });

    // 512 tokens is converted with headroom to 1,536 characters per chunk.
    expect(await readRows(vector)).toHaveLength(4);
    expect(embedder.embedded).toHaveLength(4);
    expect(embedder.embedded.every(chunk => chunk.length <= 1536)).toBe(true);
  });

  it('ignores maxChunkChars passed per request, so API callers cannot force one row per character', async () => {
    const { memory, vector, message } = await setup();

    await memory.saveMessages({
      messages: [message('the code word is ZEBRA-7731')],
      memoryConfig: { semanticRecall: { topK: 1, messageRange: 0, maxChunkChars: 1 } },
    });

    expect(await readRows(vector)).toHaveLength(1);
  });

  it('ignores maxChunkChars passed in an agent request', async () => {
    const { memory, storage, vector } = await setup();
    const agent = new Agent({
      id: randomUUID(),
      name: 'Recall',
      instructions: 'Answer briefly.',
      memory,
      model: createOpenAI({ apiKey: 'test-key', baseURL: `${llm.url}/v1` }).chat('gpt-4o'),
    });
    const mastra = new Mastra({ agents: { agent }, storage, logger: false });
    llm.clearFixtures();
    llm.on({ endpoint: 'chat' }, { content: 'noted' });

    const result = await agent.stream('the code word is ZEBRA-7731', {
      memory: {
        thread: randomUUID(),
        resource: randomUUID(),
        options: { semanticRecall: { topK: 1, messageRange: 0, maxChunkChars: 1 } },
      },
    });
    await result.consumeStream();
    await mastra.shutdown?.({ drainTimeout: 1000 });

    // One row for the user message and one for the reply, not one per character.
    expect(await readRows(vector)).toHaveLength(2);
  });

  it('saves a message with a custom id to a store that accepts only UUID or integer ids', async () => {
    const { memory, vector, message } = await setup({ maxChunkChars: 40 });
    // Qdrant's rule: a point id must be an unsigned integer or a UUID.
    const upsert = vector.upsert.bind(vector);
    vector.upsert = (async (args: Parameters<LibSQLVector['upsert']>[0]) => {
      const invalid = (args.ids ?? []).filter(
        id => !/^\d+$/.test(id) && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
      );
      if (invalid.length > 0) throw new Error(`not a valid point ID: ${invalid.join(', ')}`);
      return upsert(args);
    }) as LibSQLVector['upsert'];
    const custom = message('zebra stripes '.repeat(20).trim(), 'msg-abc123');

    await memory.saveMessages({ messages: [custom] });
    const first = await readRows(vector);
    await memory.saveMessages({ messages: [custom] });
    const second = await readRows(vector);

    expect(first.length).toBeGreaterThan(1);
    expect(first.every(row => row.metadata?.message_id === 'msg-abc123')).toBe(true);
    expect(second.map(row => row.id).sort()).toEqual(first.map(row => row.id).sort());
  });

  it('leaves one row when an edit shortens a long message', async () => {
    const { memory, vector, message } = await setup({ maxChunkChars: 40 });
    const long = message('zebra stripes '.repeat(20).trim());
    await memory.saveMessages({ messages: [long] });
    expect((await readRows(vector)).length).toBeGreaterThan(1);

    await memory.updateMessages({
      messages: [{ id: long.id, content: { format: 2, parts: [{ type: 'text', text: 'short zebra' }] } }],
    });

    const rows = await readRows(vector);
    expect(rows.map(row => [row.id, row.metadata?.content])).toEqual([[long.id, 'short zebra']]);
  });

  it('keeps the old row searchable when the embedder fails during an edit', async () => {
    const { memory, vector, embedder, message } = await setup();
    const saved = message('the code word is ZEBRA-7731');
    await memory.saveMessages({ messages: [saved] });

    embedder.fail(true);
    await expect(
      memory.updateMessages({
        messages: [{ id: saved.id, content: { format: 2, parts: [{ type: 'text', text: 'new text' }] } }],
      }),
    ).rejects.toThrow('embedder unavailable');

    const rows = await readRows(vector);
    expect(rows.map(row => [row.id, row.metadata?.content])).toEqual([[saved.id, 'the code word is ZEBRA-7731']]);
  });

  it('indexes a tool-result-only assistant message and recalls it by the result', async () => {
    const { memory, storage, vector, message, toolMessage, threadId, resourceId } = await setup();
    const question = message('what is the weather in Paris?');
    const answer = toolMessage('getWeather', { city: 'Paris' }, { codeWord: 'ZEBRA-7731', tempC: 18 });

    await memory.saveMessages({ messages: [question, answer] });

    // Both messages are stored; only the tool-only one used to produce no vector row at all.
    const stored = await (await storage.getStore('memory'))!.listMessages({ threadId, perPage: false });
    expect(stored.messages.map(row => row.id).sort()).toEqual([question.id, answer.id].sort());

    const answerRows = (await readRows(vector)).filter(row => row.metadata?.message_id === answer.id);
    expect(answerRows.length).toBeGreaterThan(0);
    const content = answerRows[0]!.metadata?.content as string;
    expect(content).toContain('getWeather');
    expect(content).toContain('Paris');
    expect(content).toContain('ZEBRA-7731');

    const recalled = await memory.recall({
      threadId,
      resourceId,
      vectorSearchString: 'ZEBRA',
      threadConfig: { lastMessages: false, semanticRecall: { topK: 1, messageRange: 0 } },
    });
    expect(recalled.messages.map(row => row.id)).toContain(answer.id);
  });

  it('replaces a message row with tool data when an edit swaps its text for a tool-only response', async () => {
    const { memory, vector, message, toolMessage, threadId, resourceId } = await setup();
    const saved = message('the code word is ZEBRA-7731');
    await memory.saveMessages({ messages: [saved] });
    expect((await readRows(vector)).map(row => row.id)).toEqual([saved.id]);

    const replacement = toolMessage('getWeather', { city: 'Paris' }, { codeWord: 'ZEBRA-7731', tempC: 18 }, saved.id);
    await memory.updateMessages({ messages: [{ id: saved.id, content: replacement.content }] });

    const rows = await readRows(vector);
    expect(rows.map(row => row.id)).toEqual([saved.id]);
    const content = rows[0]!.metadata?.content as string;
    expect(content).toContain('getWeather');
    expect(content).toContain('Paris');
    expect(content).toContain('ZEBRA-7731');
    expect(content).not.toContain('the code word is');

    const recalled = await memory.recall({
      threadId,
      resourceId,
      vectorSearchString: 'ZEBRA',
      threadConfig: { lastMessages: false, semanticRecall: { topK: 1, messageRange: 0 } },
    });
    expect(recalled.messages.map(row => row.id)).toContain(saved.id);
  });

  it('keeps unchanged text and refreshes the row when an edit only patches legacy toolInvocations', async () => {
    const { memory, vector, legacyToolMessage } = await setup();
    const saved = legacyToolMessage('the code word is ZEBRA-7731', [
      { state: 'result', toolCallId: 'call-1', toolName: 'getWeather', args: { city: 'Rome' }, result: { tempC: 1 } },
    ]);
    await memory.saveMessages({ messages: [saved] });
    expect((await readRows(vector))[0]!.metadata?.content as string).toContain('"tempC":1');

    await memory.updateMessages({
      messages: [
        {
          id: saved.id,
          content: {
            format: 2,
            toolInvocations: [
              {
                state: 'result',
                toolCallId: 'call-1',
                toolName: 'getWeather',
                args: { city: 'Rome' },
                result: { tempC: 2 },
              },
            ],
          },
        },
      ],
    });

    const rows = await readRows(vector);
    expect(rows.map(row => row.id)).toEqual([saved.id]);
    const content = rows[0]!.metadata?.content as string;
    expect(content).toContain('the code word is ZEBRA-7731');
    expect(content).toContain('"tempC":2');
    expect(content).not.toContain('"tempC":1');
  });
});
