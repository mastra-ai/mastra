import { MessageList } from '@mastra/core/agent';
import { InMemoryDB, InMemoryMemory } from '@mastra/core/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BufferingCoordinator } from '../buffering-coordinator';
import { ObservationalMemory } from '../observational-memory';

describe('ObservationalMemory async buffer boundary tracking', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('persists cumulative pending token boundary in recordBufferedChunk instead of chunk delta newTokens', async () => {
    const threadId = 'boundary-repro-thread';
    const resourceId = 'boundary-repro-resource';
    const storage = new InMemoryMemory({ db: new InMemoryDB() });
    await storage.saveThread({
      thread: { id: threadId, resourceId, title: 'repro', createdAt: new Date(), updatedAt: new Date() },
    });

    const om = new ObservationalMemory({
      storage,
      scope: 'thread',
      observation: {
        model: 'openai/gpt-4o-mini',
        messageTokens: 30_000,
        bufferTokens: 6_000,
        blockAfter: 1.2,
      },
      reflection: {
        model: 'openai/gpt-4o-mini',
        observationTokens: 40_000,
      },
    });

    let observerCalls = 0;
    vi.spyOn(om.observer, 'call').mockImplementation(async (_ctx, messages) => {
      observerCalls++;
      return {
        observations: `Date: Nov 27, 2026\n- Observed batch #${observerCalls} (${messages.length} msgs)`,
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      } as Awaited<ReturnType<typeof om.observer.call>>;
    });

    const tokenCounter = om.getTokenCounter();
    const unitWord = 'alpha beta gamma delta epsilon zeta eta theta iota kappa ';
    let chunkText = '';
    while (tokenCounter.countString(chunkText) < 3_200) {
      chunkText += unitWord;
    }

    const baseTime = Date.now() - 100_000;
    const messageList = new MessageList({ threadId, resourceId });
    const lockKey = om.buffering.getLockKey(threadId, resourceId);
    const obsBufKey = om.buffering.getObservationBufferKey(lockKey);

    let prevBoundary = 0;
    for (let s = 1; s <= 7; s++) {
      const msg = {
        id: `msg-${s}`,
        role: (s % 2 === 1 ? 'user' : 'assistant') as 'user' | 'assistant',
        content: { format: 2 as const, parts: [{ type: 'text' as const, text: `Step ${s}: ${chunkText}` }] },
        type: 'text' as const,
        createdAt: new Date(baseTime + s * 1000),
        threadId,
        resourceId,
      };
      await storage.saveMessages({ messages: [msg] });
      messageList.add(msg, 'memory');

      const turn = om.beginTurn({ threadId, resourceId, messageList });
      await turn.start();
      await turn.step(0).prepare();
      await turn.end();
      await om.settled();

      const rec = await storage.getObservationalMemory(threadId, resourceId);
      const dbBoundary = rec?.lastBufferedAtTokens ?? 0;
      const memBoundary = BufferingCoordinator.lastBufferedBoundary.get(obsBufKey) ?? 0;

      // Boundary must never move backward after buffering a chunk.
      expect(dbBoundary).toBeGreaterThanOrEqual(prevBoundary);
      expect(memBoundary).toBe(dbBoundary);
      prevBoundary = dbBoundary;
    }

    // At ~22,490 pending tokens with bufferTokens=6,000 (below rampPoint 23,400),
    // intervals crossed are 1 (6k), 2 (12k), 3 (18k) => exactly 3 Observer calls.
    expect(observerCalls).toBe(3);
    expect(prevBoundary).toBeGreaterThanOrEqual(18_000);
  });
});
