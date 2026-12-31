import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import type { MastraDBMessage } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';
import { expect, it, vi } from 'vitest';
import { Memory } from '../../../index';

const threadId = 'chat';
const resourceId = 'owner';
function row(n: number, snapshot = false): MastraDBMessage {
  return {
    id: String(n),
    threadId,
    resourceId,
    createdAt: new Date(1700000000000 + n),
    role: snapshot ? 'signal' : 'user',
    type: 'text',
    content: {
      format: 2,
      parts: [{ type: 'text', text: 'word '.repeat(snapshot ? 1000 : 100) }],
      ...(snapshot
        ? { metadata: { signal: { type: 'state', metadata: { state: { id: 'observational-memory' } } } } }
        : {}),
    },
  };
}

async function windowFixture(branch: boolean) {
  const storage = new InMemoryStore();
  const memory = new Memory({
    storage,
    options: {
      observationalMemory: {
        scope: branch ? 'resource' : 'thread',
        stateSignals: true,
        observation: { model: new MockLanguageModelV2(), messageTokens: 250, bufferTokens: false },
        reflection: { model: new MockLanguageModelV2() },
      },
    },
  });
  const store = (await storage.getStore('memory'))!;
  await memory.createThread({ threadId, resourceId });
  if (branch) {
    // A branch elsewhere in the resource triggers per-thread reads and a final combined trim.
    await memory.createThread({ threadId: 'parent', resourceId });
    await store.saveMessages({ messages: [{ ...row(0), threadId: 'parent' }] });
    await memory.branchThread({ threadId: 'parent', branchPointMessageId: '0' });
  }
  await store.saveMessages({ messages: Array.from({ length: 150 }, (_, i) => row(i + 1)) });
  const engine = (await memory.omEngine)!;
  const ids = async (keepStateSnapshot?: boolean) =>
    (await engine.loadUnobservedMessages({ threadId, resourceId, keepStateSnapshot })).map(m => m.id);
  return { store, ids };
}

it.each([false, true])('retains the raw window alongside a large snapshot (resource with branch: %s)', async branch => {
  const { store, ids } = await windowFixture(branch);
  const raw = await ids();
  expect(raw).toContain('150');
  expect(raw).not.toContain('1');
  await store.saveMessages({ messages: [row(151, true)] });
  expect(await ids()).toEqual(raw);
  expect(await ids(true)).toEqual([...raw, '151']);
});

it('stops paging once raw history reaches the budget after snapshot-heavy pages', async () => {
  const { store, ids } = await windowFixture(false);
  const raw = await ids();
  const snapshots = Array.from({ length: 101 }, (_, i) => row(151 + i, true));
  await store.saveMessages({ messages: snapshots });
  const pages = vi.spyOn(store, 'listMessages');
  expect(await ids(true)).toEqual([...raw, ...snapshots.map(m => m.id)]);
  expect(pages.mock.calls.map(([input]) => input.page)).toEqual([0, 1, 2]);
});

it('keeps the current chat snapshot when newer messages from another chat fill the combined window', async () => {
  const { store, ids } = await windowFixture(true);
  await store.saveMessages({ messages: [row(151, true)] });
  // Newer rows in a sibling chat move the combined cutoff past this chat's snapshot.
  await store.saveMessages({
    messages: Array.from({ length: 150 }, (_, i) => ({ ...row(200 + i), id: `other-${i}`, threadId: 'parent' })),
  });
  const kept = await ids(true);
  expect(kept).not.toContain('150');
  expect(kept).toContain('other-149');
  expect(kept).toContain('151');
  expect(kept.indexOf('151')).toBeLessThan(kept.indexOf('other-149'));
});
