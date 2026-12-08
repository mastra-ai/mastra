import type { MastraDBMessage } from '@mastra/core/agent';
import probeImageSize from 'probe-image-size';
import { describe, expect, it, vi } from 'vitest';

import { readNewestWindow } from '../history-window';
import { TokenCounter } from '../token-counter';

vi.mock('probe-image-size', () => ({
  default: vi.fn(),
}));

const FILLER = 'The customer described the warehouse inventory, the delivery schedule and the billing contact.';

function textRow(index: number): MastraDBMessage {
  return {
    id: `text-${String(index).padStart(3, '0')}`,
    threadId: 'thread',
    resourceId: 'resource',
    role: index % 2 === 0 ? 'user' : 'assistant',
    createdAt: new Date(Date.UTC(2026, 0, 1) + index * 1000),
    content: { format: 2, parts: [{ type: 'text', text: `Fact ${index}. ${FILLER}` }] },
  } as MastraDBMessage;
}

function imageRow(index: number): MastraDBMessage {
  return {
    id: `image-${index}`,
    threadId: 'thread',
    resourceId: 'resource',
    role: 'user',
    createdAt: new Date(Date.UTC(2026, 0, 2) + index * 1000),
    content: {
      format: 2,
      parts: [{ type: 'file', mimeType: 'image/png', data: `https://example.com/pixel-${index}.png` }],
    },
  } as MastraDBMessage;
}

/** Serve rows newest-first in pages, the way a store answers a DESC listMessages call. */
function pagesOf(rows: MastraDBMessage[], dropFromPage?: (page: number, rows: MastraDBMessage[]) => MastraDBMessage[]) {
  const newestFirst = [...rows].reverse();
  return async (page: number, perPage: number) => {
    const slice = newestFirst.slice(page * perPage, (page + 1) * perPage);
    return {
      messages: dropFromPage ? dropFromPage(page, slice) : slice,
      hasMore: (page + 1) * perPage < newestFirst.length,
    };
  };
}

describe('readNewestWindow', () => {
  it('keeps reading when a store returns a short page that is not the last one', async () => {
    const tokenCounter = new TokenCounter();
    const rows = Array.from({ length: 200 }, (_, index) => textRow(index));
    const windowTokens = await tokenCounter.countMessagesAsync(rows.slice(-80));

    // The store drops one row from the first page after applying LIMIT, as LibSQL and
    // Postgres do when MessageList normalization removes a system row.
    const window = await readNewestWindow(
      { tokenCounter, windowTokens, skip: () => false },
      pagesOf(rows, (page, slice) => (page === 0 ? slice.slice(1) : slice)),
    );

    expect(window.length).toBeGreaterThan(60);
    expect(window.at(-1)!.id).toBe('text-198');
  });

  it('keeps each message once when a row arriving between page reads shifts the next page', async () => {
    const tokenCounter = new TokenCounter();
    const rows = Array.from({ length: 200 }, (_, index) => textRow(index));
    const windowTokens = await tokenCounter.countMessagesAsync(rows.slice(-80));
    const newestFirst = [...rows].reverse();

    // After page 0 is read a new row lands, so every later offset page starts one row earlier
    // and repeats the last row of the page before it.
    const window = await readNewestWindow({ tokenCounter, windowTokens, skip: () => false }, async (page, perPage) => {
      const start = page === 0 ? 0 : page * perPage - 1;
      const slice = newestFirst.slice(start, start + perPage);
      return { messages: slice, hasMore: start + perPage < newestFirst.length };
    });

    const ids = window.map(message => message.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.at(-1)).toBe('text-199');
    expect(await tokenCounter.countMessagesAsync(window)).toBeGreaterThanOrEqual(windowTokens);
  });

  it('counts images the way the observation threshold does', async () => {
    // Measured 1x1 images cost far less than Anthropic's estimate for an image of unknown size.
    vi.mocked(probeImageSize).mockResolvedValue({ width: 1, height: 1 } as never);
    const tokenCounter = new TokenCounter({ model: 'anthropic/claude-sonnet-4-5' });
    const text = Array.from({ length: 100 }, (_, index) => textRow(index));
    const images = [0, 1, 2].map(imageRow);
    const windowTokens = 2_000;

    const window = await readNewestWindow(
      { tokenCounter, windowTokens, skip: () => false },
      pagesOf([...text, ...images]),
    );

    // The window must hold as many tokens as the threshold will count, so it reaches into the text.
    expect(await tokenCounter.countMessagesAsync(window)).toBeGreaterThanOrEqual(windowTokens);
    expect(window.some(message => message.id === 'text-099')).toBe(true);
  });
});
