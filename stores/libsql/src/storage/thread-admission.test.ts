import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '@mastra/core/agent';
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

/** Answers each turn with "answer to: <last user text>"; a turn whose text is in `holds` waits for its promise. */
function makeModel(prompts: Prompt[], holds: Map<string, Promise<void>>) {
  return new MastraLanguageModelV2Mock({
    doStream: async ({ prompt }: { prompt: Prompt }) => {
      prompts.push(prompt);
      const users = prompt.filter(m => m.role === 'user');
      const last = JSON.stringify(users[users.length - 1]?.content ?? '');
      const text = [...holds.keys(), 'second question'].find(key => last.includes(key)) ?? 'unknown';
      await holds.get(text);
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

async function startServer(url: string, prompts: Prompt[], holds: Map<string, Promise<void>>) {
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
  const mastra = new Mastra({ logger: false, agents: { support: agent }, storage });
  servers.push({ mastra, storage });
  return { agent: mastra.getAgent('support'), memoryStore: (await storage.getStore('memory'))! };
}

async function textOf(output: { fullStream: AsyncIterable<any> }) {
  let text = '';
  for await (const chunk of output.fullStream) if (chunk.type === 'text-delta') text += chunk.payload.text;
  return text;
}

describe('thread admission on a shared LibSQL file', () => {
  it('a message sent to a thread another server is answering waits for that turn and sees its answer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'libsql-thread-admission-'));
    dirs.push(dir);
    const url = `file:${join(dir, 'mastra.db')}`;
    const prompts: Prompt[] = [];
    let release!: () => void;
    const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
    const memory = { thread: 'support-thread', resource: 'customer' };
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
