import { expect, it, vi } from 'vitest';
import { knowledgeBodyChunks } from '../page-body';

const work = vi.hoisted(() => ({ characters: 0 }));
vi.mock('tokenx', async importOriginal => {
  const actual = await importOriginal<typeof import('tokenx')>();
  return {
    ...actual,
    estimateTokenCount(text: string) {
      work.characters += text.length;
      return actual.estimateTokenCount(text);
    },
    sliceByTokens(text: string, start: number, end?: number) {
      work.characters += text.length;
      return actual.sliceByTokens(text, start, end);
    },
  };
});

it('bounds the text passed to token counting and slicing for one long block', () => {
  const body = 'a!'.repeat(50_000);
  const chunks = knowledgeBodyChunks(body, 500, 0);
  expect(chunks.join('')).toBe(body);
  expect(work.characters).toBeLessThan(body.length * 24);
});

it('keeps long whitespace and whole characters at a window boundary', () => {
  const body = `start${' '.repeat(40_000)}${'😀漢'.repeat(10_000)}`;
  const chunks = knowledgeBodyChunks(body, 501, 0);
  expect(chunks.join('')).toBe(body);
  for (const chunk of chunks) expect(chunk).not.toMatch(/[\uD800-\uDFFF]/u);
});

it('stops at the requested prefix without tokenizing the discarded tail', () => {
  const prefix = 'a!'.repeat(20_000);
  const expected = knowledgeBodyChunks(prefix, 500, 50).slice(0, 4);
  work.characters = 0;
  expect(knowledgeBodyChunks(prefix.repeat(10), 500, 50, 4)).toEqual(expected);
  expect(work.characters).toBeLessThan(100_000);
});
