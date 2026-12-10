import type { MastraDBMessage } from '@mastra/core/agent';
import { InMemoryDB, InMemoryMemory } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';

import { ObservationalMemory } from '../observational-memory';

const estimate = { v: 8, source: 'part', tokens: 7 };
const PARTS = 2_000;
// Every text has the same length, so a key built from the text length alone puts them all in one bucket.
const text = (i: number) => `p${String(i).padStart(7, '0')}`;
const counted = (part: Record<string, unknown>) => ({
  ...part,
  providerMetadata: { mastra: { tokenEstimate: estimate } },
});

// Comparing a counted part with a stored one walks the counted part's keys, so counting key walks counts the checks.
let comparisons = 0;
const watched = (part: Record<string, unknown>) =>
  new Proxy(part, {
    ownKeys(target) {
      comparisons++;
      return Reflect.ownKeys(target);
    },
  });

function message(parts: any[]): MastraDBMessage {
  return {
    id: 'assistant-1',
    role: 'assistant',
    threadId: 't',
    resourceId: 'r',
    createdAt: new Date('2026-01-01'),
    content: { format: 2, parts },
  };
}

async function writeBack(storedParts: any[], liveParts: any[]) {
  const storage = new InMemoryMemory({ db: new InMemoryDB() });
  await storage.saveThread({
    thread: { id: 't', resourceId: 'r', createdAt: new Date(), updatedAt: new Date(), metadata: {} },
  });
  const om = new ObservationalMemory({
    storage,
    scope: 'thread',
    observation: { model: 'test-model', messageTokens: 1_000_000_000, bufferTokens: false, bufferOnIdle: false },
    reflection: { model: 'test-model', observationTokens: 1_000_000_000 },
  });
  await storage.saveMessages({ messages: [message(storedParts)] });
  comparisons = 0;
  await om.persistMessages([message(liveParts.map(watched))], 't', 'r', new Set(['assistant-1']));
  const { messages } = await storage.listMessagesById({ messageIds: ['assistant-1'] });
  return messages[0]!.content.parts.map(part => (part as any).providerMetadata?.mastra?.tokenEstimate);
}

describe('writing token counts back onto many same-shape parts', () => {
  it('does not compare every stored part with every counted part when none match', async () => {
    const ids = [...Array(PARTS).keys()];
    const estimates = await writeBack(
      ids.map(i => ({ type: 'text', text: text(i).replace('p', 'q') })),
      ids.map(i => counted({ type: 'text', text: text(i) })),
    );

    expect(estimates.every(e => e === undefined)).toBe(true);
    expect(comparisons).toBeLessThanOrEqual(PARTS);
  });

  it('matches same-length parts stored in reverse order without a quadratic scan', async () => {
    const ids = [...Array(PARTS).keys()];
    const estimates = await writeBack(
      [...ids].reverse().map(i => ({ type: 'text', text: text(i) })),
      ids.map(i => counted({ type: 'text', text: text(i) })),
    );

    expect(estimates.every(e => e?.tokens === 7)).toBe(true);
    expect(comparisons).toBeLessThanOrEqual(PARTS);
  });

  it('bounds the checks when many parts share the same text but none match', async () => {
    const ids = [...Array(PARTS).keys()];
    const estimates = await writeBack(
      ids.map(i => ({ type: 'text', text: 'same', providerMetadata: { other: { n: i } } })),
      ids.map(() => counted({ type: 'text', text: 'same' })),
    );

    expect(estimates.every(e => e === undefined)).toBe(true);
    expect(comparisons).toBeLessThanOrEqual(PARTS * 32);
  });

  it('still gives every identical part its count, first in first out', async () => {
    const ids = [...Array(PARTS).keys()];
    const estimates = await writeBack(
      ids.map(() => ({ type: 'text', text: 'same' })),
      ids.map(i => ({
        type: 'text',
        text: 'same',
        providerMetadata: { mastra: { tokenEstimate: { ...estimate, tokens: i } } },
      })),
    );

    expect(estimates.map(e => e?.tokens)).toEqual(ids);
    expect(comparisons).toBe(PARTS);
  });
});
