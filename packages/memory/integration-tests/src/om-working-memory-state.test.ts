import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { InMemoryStore } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
import { Memory } from '@mastra/memory';
import { describe, expect, it } from 'vitest';

const chat = { threadId: 'first', resourceId: 'resource' };
const profile = '# Profile\nName: Indigo\nCity: Lima';
const changed = profile.replace('Lima', 'Paris');

function model(prompts: string[][], text: string) {
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      // The adapter stamps reloaded signal parts with a new internal creation time.
      prompts.push(
        prompt.map(message => JSON.stringify(message, (key, value) => (key === 'createdAt' ? undefined : value))),
      );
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
    },
  });
}

for (const adapter of ['memory', 'libsql']) {
  describe(`working-memory state with observational memory (${adapter})`, () => {
    async function setup(mode = 'plain') {
      const storage = adapter === 'memory' ? new InMemoryStore() : new LibSQLStore({ id: 'test', url: ':memory:' });
      const prompts: string[][] = [];
      const observer: string[][] = [];
      function build() {
        const memory = new Memory({
          storage,
          options: {
            workingMemory: {
              enabled: true,
              scope: 'resource',
              ...(mode === 'managed' ? {} : { useStateSignals: true }),
              ...(mode === 'json'
                ? { schema: { type: 'object' as const, properties: { name: { type: 'string' as const } } } }
                : { template: '# Profile\nName:\nCity:' }),
            },
            observationalMemory: {
              scope: mode === 'shared' ? 'resource' : 'thread',
              model: model(observer, '<observations>\n* User asked about a schedule.\n</observations>'),
              observation: { messageTokens: 100000, manageWorkingMemory: mode === 'managed' },
            },
          },
        });
        const agent = new Agent({
          id: 'test',
          name: 'test',
          instructions: 'Be brief.',
          model: model(prompts, 'Monday'),
          memory,
        });
        return { agent, memory };
      }
      const { agent, memory } = build();
      await memory.createThread(chat);
      const update = (workingMemory: string) => memory.updateWorkingMemory({ ...chat, workingMemory });
      if (mode !== 'empty') await update(mode === 'json' ? JSON.stringify({ name: 'Indigo' }) : profile);
      async function turn(thread = chat.threadId) {
        const current = mode === 'restart' ? build() : { agent, memory };
        const result = await current.agent.stream(`Schedule ${prompts.length}?`, {
          memory: { thread, resource: chat.resourceId },
        });
        await result.consumeStream();
        await current.memory.settled();
        return prompts.at(-1)!.filter(message => message.includes('<working-memory'));
      }
      const store = (await storage.getStore('memory'))!;
      async function signals(threadId = chat.threadId) {
        return (await store.listMessages({ threadId, perPage: false })).messages.filter(row => row.role === 'signal');
      }
      return { memory, store, signals, turn, prompts, observer, update };
    }

    it.each(['plain', 'restart', 'managed', 'json'])(
      'keeps the original snapshot and prompt prefix: %s',
      async mode => {
        const { turn, signals, prompts } = await setup(mode);
        for (let i = 0; i < 3; i++) expect(await turn()).toEqual([expect.stringContaining('Indigo')]);
        expect(await signals()).toHaveLength(1);
        for (const [i, previous] of prompts.slice(0, -1).entries()) {
          expect(prompts[i + 1]!.slice(0, previous.length)).toEqual(previous);
        }
      },
    );

    it('appends one delta on change', async () => {
      const { turn, update, signals } = await setup();
      await turn();
      await turn();
      await update(changed);
      expect(await turn()).toEqual([expect.stringContaining('Lima'), expect.stringContaining('unified-diff')]);
      expect(await signals()).toHaveLength(2);
    });

    it('stores one fresh snapshot when a delta outlives the snapshot it was based on', async () => {
      const { turn, update, memory, signals } = await setup();
      await turn();
      await turn();
      const om = (await memory.omEngine)!;
      expect((await om.buffer({ ...chat, skipMinimumTokenCheck: true })).buffered).toBe(true);
      await update(changed);
      expect(await turn()).toEqual([expect.stringContaining('Lima'), expect.stringContaining('unified-diff')]);
      expect((await om.activate(chat)).activated).toBe(true);
      for (let i = 0; i < 3; i++) {
        const state = await turn();
        expect(state.at(-1)).toContain('City: Paris');
        expect(state.at(-1)).not.toContain('unified-diff');
      }
      // The original snapshot, the delta, and one replacement.
      expect(await signals()).toHaveLength(3);
    });

    it('keeps only the first of eight repeated snapshots on upgrade', async () => {
      const { turn, signals, store, memory } = await setup();
      await turn();
      const first = (await signals())[0]!;
      await store.saveMessages({
        messages: Array.from({ length: 7 }, (_, i) => ({
          ...first,
          id: `copy-${i}`,
          createdAt: new Date(first.createdAt.getTime() + i + 1),
        })),
      });
      expect(await signals()).toHaveLength(8);
      expect((await memory.getContext(chat)).messages.filter(row => row.role === 'signal').map(row => row.id)).toEqual([
        first.id,
      ]);
      expect(await turn()).toEqual([expect.stringContaining('Indigo')]);
    });

    it.each(['sync', 'buffered', 'reflected'])(
      'restores a full current snapshot immediately after pruning: %s',
      async path => {
        const { turn, update, memory, signals } = await setup();
        await turn();
        await turn();
        const snapshot = (await signals())[0]!;
        const om = (await memory.omEngine)!;
        if (path === 'buffered') {
          expect((await om.buffer({ ...chat, skipMinimumTokenCheck: true })).buffered).toBe(true);
          expect((await om.activate(chat)).activated).toBe(true);
        } else {
          expect((await om.observe({ ...chat, force: true })).observed).toBe(true);
          if (path === 'reflected') expect((await om.reflect(chat.threadId, chat.resourceId)).reflected).toBe(true);
        }
        expect((await om.getRecord(chat.threadId, chat.resourceId))!.lastObservedAt!.getTime()).toBeGreaterThan(
          snapshot.createdAt.getTime(),
        );
        await update(changed);
        const state = await turn();
        expect(state).toEqual([expect.stringContaining('Paris')]);
        expect(state[0]).toContain('Indigo');
        expect(state[0]).not.toContain('unified-diff');
      },
    );

    it('keeps thread-local snapshots when working memory and observations are shared', async () => {
      const { turn, update, memory, signals } = await setup('shared');
      const other = { ...chat, threadId: 'second' };
      await memory.createThread(other);
      await turn();
      await turn(other.threadId);
      await update(changed);
      await turn();
      const rows = (await memory.getContext(other)).messages.filter(row => row.role === 'signal');
      expect(rows.map(row => row.id)).toEqual((await signals(other.threadId)).map(row => row.id));
      expect(await turn(other.threadId)).toEqual([expect.stringContaining('Lima'), expect.stringContaining('Paris')]);
    });

    it('keeps the prompt snapshot out of a forced observation from storage', async () => {
      const { turn, memory, signals, observer } = await setup();
      await turn();
      const snapshot = (await signals())[0]!;
      const om = (await memory.omEngine)!;
      const result = await om.observe({ ...chat, force: true });
      expect(result.observed).toBe(true);
      expect(observer).toHaveLength(1);
      expect(JSON.stringify(observer)).not.toContain('Indigo');
      expect(result.record.observedMessageIds).not.toContain(snapshot.id);
    });

    it('does not observe, buffer or charge tokens for a stored snapshot', async () => {
      const { turn, memory, observer, signals } = await setup();
      await turn();
      const om = (await memory.omEngine)!;
      const snapshot = (await signals())[0]!;
      await turn();
      const control = await setup('empty');
      await control.turn();
      await control.turn();
      const controlOM = (await control.memory.omEngine)!;
      expect((await om.getRecord(chat.threadId, chat.resourceId))!.pendingMessageTokens).toBe(
        (await controlOM.getRecord(chat.threadId, chat.resourceId))!.pendingMessageTokens,
      );
      const messages = await om.loadUnobservedMessages(chat);
      expect(messages.map(row => row.id)).not.toContain(snapshot.id);
      const pending = (await om.getStatus(chat)).pendingTokens;
      expect(pending).toBeGreaterThan(0);
      expect((await om.getStatus({ ...chat, messages: [...messages, snapshot] })).pendingTokens).toBe(pending);
      const result = await om.buffer({ ...chat, skipMinimumTokenCheck: true });
      expect(result.buffered).toBe(true);
      expect(JSON.stringify(result.record.bufferedObservationChunks)).not.toContain(snapshot.id);
      expect(observer).toHaveLength(1);
      expect(JSON.stringify(observer)).not.toContain('Indigo');
    });
  });
}
