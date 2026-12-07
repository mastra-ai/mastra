import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { expect, it, vi } from 'vitest';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function model(text: string, before: () => Promise<void> = async () => {}) {
  return new MockLanguageModelV2({
    doGenerate: async () => {
      await before();
      return { content: [{ type: 'text', text }], finishReason: 'stop', usage, warnings: [] };
    },
    doStream: async () => {
      await before();
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: text },
          { type: 'text-end', id: 't' },
          { type: 'finish', finishReason: 'stop', usage },
        ]),
      };
    },
  });
}

// #32337: shutdown closed storage while a buffered observation was still being written, leaving no
// chunk and a stuck buffering flag in the database.
it('keeps storage open until an agent memory observation in flight is saved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shutdown-memory-drain-'));
  const url = `file:${join(dir, 'memory.db')}`;
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  let observerStarted = false;
  const errors: unknown[] = [];
  const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(args));
  try {
    const storage = new LibSQLStore({ id: 'shutdown-drain', url });
    await storage.init();
    const memory = new Memory({
      storage,
      options: {
        observationalMemory: {
          model: model('<observations>\n- a fact\n</observations>', async () => {
            observerStarted = true;
            await gate;
          }),
          scope: 'thread',
          observation: { messageTokens: 400, bufferTokens: 50 },
        },
      },
    });
    // The reporter's setup: memory lives on the agent only, not in Mastra's memory registry.
    const agent = new Agent({ id: 'a', name: 'a', instructions: 'talk', model: model('fox '.repeat(150)), memory });
    const mastra = new Mastra({ storage, agents: { a: agent }, logger: false });
    expect(mastra.listMemory()).toEqual({});

    for (const prompt of ['hello', 'and then?']) {
      await mastra.getAgent('a').generate(prompt, { memory: { thread: 'thread', resource: 'resource' } });
    }
    await vi.waitFor(() => expect(observerStarted).toBe(true));

    let shutdownDone = false;
    const shutdown = mastra.shutdown({ drainTimeout: 10_000 }).then(() => {
      shutdownDone = true;
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(shutdownDone).toBe(false);

    release();
    await shutdown;

    const reopened = new LibSQLStore({ id: 'reopened', url });
    await reopened.init();
    try {
      const record = await (await reopened.getStore('memory'))!.getObservationalMemory('thread', 'resource');
      expect(record?.isBufferingObservation).toBe(false);
      expect(record?.bufferedObservationChunks ?? []).toHaveLength(1);
    } finally {
      await reopened.close();
    }
    expect(errors).toEqual([]);
  } finally {
    release();
    errorSpy.mockRestore();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
