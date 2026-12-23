import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '@mastra/core/agent';
import { InMemoryServerCache } from '@mastra/core/cache';
import { EventEmitterPubSub } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { MastraLanguageModelV2Mock, simulateReadableStream } from '@mastra/core/test-utils/llm-mock';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { LibSQLStore } from './index';

/**
 * Two servers of one deployment share a LibSQL database file, each with its own client, Mastra instance and
 * in-process pubsub. A durable agent on that memory is admitted to its thread by the store (`tryAdmitSignalRun`),
 * so a message sent to a thread another server is answering waits for that turn instead of running beside it.
 */

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

type Prompt = Array<{ role: string; content: unknown }>;

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // On Windows the local driver keeps a closed database file open until the process exits.
    }
  }
});

const servers: { mastra: Mastra; storage: LibSQLStore }[] = [];
afterEach(async () => {
  for (const { mastra, storage } of servers.splice(0)) {
    await mastra.shutdown().catch(() => {});
    await storage.close();
  }
});

/**
 * Answers each turn with "answer to: <last user text>"; a turn whose text is in `holds` waits for its promise, or
 * fails if its call is aborted first.
 */
function makeModel(prompts: Prompt[], holds: Map<string, Promise<void>>) {
  return new MastraLanguageModelV2Mock({
    doStream: async ({ prompt, abortSignal }: { prompt: Prompt; abortSignal?: AbortSignal }) => {
      prompts.push(prompt);
      const users = prompt.filter(m => m.role === 'user');
      const last = JSON.stringify(users[users.length - 1]?.content ?? '');
      const text = [...holds.keys(), 'second question'].find(key => last.includes(key)) ?? 'unknown';
      await Promise.race([
        holds.get(text),
        new Promise(resolve => abortSignal?.addEventListener('abort', resolve, { once: true })),
      ]);
      abortSignal?.throwIfAborted();
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: `answer to: ${text}` },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: 'stop', usage },
          ],
        }),
      };
    },
  } as never);
}

/** A pubsub and server cache several servers share; without one each server delivers only inside itself. */
type Bus = { pubsub: EventEmitterPubSub; cache: InMemoryServerCache };

async function startServer(url: string, prompts: Prompt[], holds: Map<string, Promise<void>>, bus?: Bus) {
  const storage = new LibSQLStore({ id: 'thread-admission', url });
  await storage.init();
  const agent = new Agent({
    id: 'support',
    name: 'support',
    instructions: 'Help the customer.',
    model: makeModel(prompts, holds),
    memory: new MockMemory({ storage, options: { lastMessages: 20 } }),
    durable: { executionEngine: 'default' },
  });
  const mastra = new Mastra({ logger: false, agents: { support: agent }, storage, ...bus });
  servers.push({ mastra, storage });
  return { agent: mastra.getAgent('support'), memoryStore: (await storage.getStore('memory'))! };
}

async function textOf(output: { fullStream: AsyncIterable<any> }) {
  let text = '';
  for await (const chunk of output.fullStream) if (chunk.type === 'text-delta') text += chunk.payload.text;
  return text;
}

function fileUrl() {
  const dir = mkdtempSync(join(tmpdir(), 'libsql-thread-admission-'));
  dirs.push(dir);
  return `file:${join(dir, 'mastra.db')}`;
}

// A libsql server (sqld) at LIBSQL_REMOTE_TEST_URL, over http and over websockets, as in `signal-admission.test.ts`.
const remoteUrl = process.env.LIBSQL_REMOTE_TEST_URL;
const databases: [string, () => string][] = [
  ['a shared LibSQL file', fileUrl],
  ...(remoteUrl
    ? ([
        ['a LibSQL server over http', () => remoteUrl.replace(/^ws/, 'http')],
        ['a LibSQL server over ws', () => remoteUrl.replace(/^http/, 'ws')],
      ] as [string, () => string][])
    : []),
];

describe.each(databases)('thread admission on %s', (_, databaseUrl) => {
  it('a message sent to a thread another server is answering waits for that turn and sees its answer', async () => {
    const url = databaseUrl();
    const prompts: Prompt[] = [];
    let release!: () => void;
    const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
    // A server keeps its database across runs, so each run gets its own thread.
    const memory = { thread: `support-thread-${randomUUID()}`, resource: 'customer' };
    const first = await startServer(url, prompts, holds);
    const second = await startServer(url, prompts, holds);

    const firstTurn = await first.agent.stream('first question', { memory });
    const firstText = textOf(firstTurn);
    await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);

    // Observed only, to know the second message was refused while the first turn ran.
    const admit = vi.spyOn(second.memoryStore, 'tryAdmitSignalRun');
    const secondTurn = second.agent.stream('second question', { memory });
    await expect.poll(async () => (await admit.mock.results[0]?.value)?.acquired, { timeout: 10_000 }).toBe(false);
    expect(prompts).toHaveLength(1);

    release();
    expect(await firstText).toBe('answer to: first question');
    expect(await textOf(await secondTurn)).toBe('answer to: second question');

    // The second turn's model call saw the first turn's question and answer, in order.
    expect(prompts).toHaveLength(2);
    const seen = JSON.stringify(prompts[1]);
    expect(seen.indexOf('answer to: first question')).toBeGreaterThan(seen.indexOf('first question'));
    expect(seen.indexOf('second question')).toBeGreaterThan(seen.indexOf('answer to: first question'));
  }, 60_000);
});

describe('thread admission on a shared LibSQL file', () => {
  /** The first server's turn waits in its model call; the second server shares `bus` with it, or has its own. */
  async function holdFirstTurn(sharedBus: boolean) {
    const url = fileUrl();
    const prompts: Prompt[] = [];
    let release!: () => void;
    const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
    const bus = sharedBus ? { pubsub: new EventEmitterPubSub(), cache: new InMemoryServerCache() } : undefined;
    const first = await startServer(url, prompts, holds, bus);
    const second = await startServer(url, prompts, holds, bus);
    const firstTurn = await first.agent.stream('first question', {
      memory: { thread: target.threadId, resource: target.resourceId },
    });
    const types: string[] = [];
    let text = '';
    const firstDone = (async () => {
      for await (const chunk of firstTurn.fullStream as AsyncIterable<any>) {
        types.push(chunk.type);
        if (chunk.type === 'text-delta') text += chunk.payload.text;
      }
      return { text, types };
    })();
    await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);
    return { second, prompts, release, firstDone, firstRunId: firstTurn.runId };
  }

  const target = { resourceId: 'customer', threadId: 'support-thread' };
  const buses = [
    { bus: 'its own bus', sharedBus: false },
    { bus: 'a shared bus', sharedBus: true },
  ];

  // The wake finds the thread's signal run in the database and stores the message as a row for it, so the message
  // reaches that run whatever the bus does.
  it.each(buses)(
    'a wake sent from a server on $bus reaches the answering run once',
    async ({ sharedBus }) => {
      const s = await holdFirstTurn(sharedBus);
      const accepted = await s.second.agent.sendSignal(
        { type: 'user-message', contents: 'second question' },
        { ...target, ifIdle: { behavior: 'wake' } },
      ).accepted;
      s.release();

      expect(accepted).toMatchObject({ action: 'deliver', runId: s.firstRunId });
      await s.firstDone;
      const seenBy = () => s.prompts.filter(p => JSON.stringify(p).includes('second question'));
      // The first server's run put it to the model, in one request.
      await expect.poll(() => seenBy().length, { timeout: 10_000 }).toBe(1);
      expect(await s.second.memoryStore.listPendingSignals({ threadId: target.threadId })).toEqual([]);
      expect(seenBy()).toHaveLength(1);
    },
    60_000,
  );

  it.each(buses)(
    'an abort from a server on $bus of the answering run',
    async ({ sharedBus }) => {
      const s = await holdFirstTurn(sharedBus);
      const aborted = await s.second.agent.__abortThreadStreamAcrossProcesses(target);
      // A local bus the run is not on reaches nothing, so the abort says so, as with the lease; a shared bus reaches
      // the run the database names.
      expect(aborted).toBe(sharedBus);

      if (!sharedBus) {
        s.release();
        expect((await s.firstDone).text).toBe('answer to: first question');
        return;
      }
      // The held model call ends on the abort, before any release.
      const { types } = await s.firstDone;
      s.release();
      expect(types).toContain('abort');
      expect(types).not.toContain('text-delta');
    },
    60_000,
  );
});
