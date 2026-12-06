import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';

import { listAgentThreads, timeAgo } from './threads';

describe('listAgentThreads', () => {
  it("lists a local agent's threads for one resource from its memory, newest first", async () => {
    const memory = new MockMemory({ storage: new InMemoryStore() });
    const agent = new Agent({ name: 'a', instructions: 'x', model: new MockLanguageModelV2(), memory });
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000);
    await memory.saveThread({
      thread: { id: 'old', title: 'Old', resourceId: 'u1', createdAt: at(90), updatedAt: at(90) },
    });
    await memory.saveThread({ thread: { id: 'new', title: '', resourceId: 'u1', createdAt: at(5), updatedAt: at(5) } });
    await memory.saveThread({
      thread: { id: 'other', title: 'Other', resourceId: 'u2', createdAt: at(1), updatedAt: at(1) },
    });

    const threads = await listAgentThreads(agent, 'u1');

    expect(threads.map(t => [t.id, t.title])).toEqual([
      ['new', undefined],
      ['old', 'Old'],
    ]);
  });

  it('returns nothing for an agent without memory', async () => {
    const agent = new Agent({ name: 'a', instructions: 'x', model: new MockLanguageModelV2() });
    expect(await listAgentThreads(agent, 'u1')).toEqual([]);
  });
});

describe('timeAgo', () => {
  it('formats recent and old dates', () => {
    const now = new Date('2026-12-06T12:00:00Z');
    expect(timeAgo(new Date('2026-12-06T11:59:30Z'), now)).toBe('just now');
    expect(timeAgo(new Date('2026-12-06T11:55:00Z'), now)).toBe('5m ago');
    expect(timeAgo(new Date('2026-12-06T09:00:00Z'), now)).toBe('3h ago');
    expect(timeAgo(new Date('2026-12-03T12:00:00Z'), now)).toBe('3d ago');
    expect(timeAgo(new Date('2026-09-01T12:00:00Z'), now)).toBe('2026-09-01');
  });
});
