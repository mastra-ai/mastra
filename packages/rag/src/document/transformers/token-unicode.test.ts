import { getEncoding } from 'js-tiktoken';
import { describe, expect, it } from 'vitest';

import { splitTextOnTokens } from './token';

/**
 * Regressions for #31721: a token window must never be decoded while it is cut
 * through the middle of a character. The partial UTF-8 bytes decode to U+FFFD,
 * so the emitted chunk is corrupt and no longer matches the source text.
 *
 * These tests exercise the real `cl100k_base` tokenizer on purpose. The mocked
 * tokenizer in `token.test.ts` cannot produce partial characters, which is why
 * the corruption was invisible there.
 */

const REPLACEMENT_CHAR = '\uFFFD';
const encoding = getEncoding('cl100k_base');

const encode = (text: string) => Array.from(encoding.encode(text));
const decode = (tokens: number[]) => encoding.decode(tokens);

/** Mirrors the non-trimming tokenizer `TokenTransformer.splitText()` builds. */
const split = (text: string, tokensPerChunk: number, overlap: number) =>
  splitTextOnTokens({ text, tokenizer: { tokensPerChunk, overlap, encode, decode } });

const FIXTURES: Array<[string, string]> = [
  ['chinese', '检索增强生成需要保留原始文本。中文分块不应该损坏字符。'],
  ['hindi', 'पुनर्प्राप्ति संवर्धित जनरेशन मूल पाठ को सुरक्षित रखता है।'],
  ['japanese', '検索拡張生成では元の文字列を保持する必要があります。'],
  ['emoji', 'Hello 👋🏽 world 🌍! Mastra 🚀 Unicode 🧪. '],
  ['mixed scripts', 'English 中文 हिन्दी 日本語 👋🏽🌍🚀🧪\n'],
];

const WINDOWS: Array<{ tokensPerChunk: number; overlap: number }> = [
  { tokensPerChunk: 7, overlap: 0 },
  { tokensPerChunk: 7, overlap: 2 },
  { tokensPerChunk: 3, overlap: 0 },
  { tokensPerChunk: 50, overlap: 10 },
];

describe('splitTextOnTokens Unicode boundaries', () => {
  describe.each(FIXTURES)('%s', (_name, fixture) => {
    const source = fixture.repeat(12);

    it.each(WINDOWS)(
      'never emits a partial character at maxSize $tokensPerChunk / overlap $overlap',
      ({ tokensPerChunk, overlap }) => {
        const chunks = split(source, tokensPerChunk, overlap);

        expect(chunks.length).toBeGreaterThan(1);
        // No window was decoded while cut through a character: the source has no
        // replacement characters of its own, so none may appear in the output.
        expect(chunks.filter(chunk => chunk.includes(REPLACEMENT_CHAR))).toEqual([]);
        // Chunks are the raw decoded windows, so each one is an exact slice of
        // the source rather than a re-encoded or trimmed approximation.
        for (const chunk of chunks) {
          expect(chunk.length).toBeGreaterThan(0);
          expect(source).toContain(chunk);
        }
        // A window never silently grows past the token budget it was given.
        for (const chunk of chunks) {
          expect(encode(chunk).length).toBeLessThanOrEqual(tokensPerChunk);
        }
        if (overlap === 0) {
          expect(chunks.join('')).toBe(source);
        }
      },
    );
  });

  describe('literal replacement characters in the source', () => {
    const literalSources: Array<[string, string]> = [
      ['surrounded by text', 'before\uFFFDafter'.repeat(12)],
      ['alone', '\uFFFD'.repeat(30)],
    ];

    it.each(literalSources)('keeps %s in the source instead of stripping it', (_name, source) => {
      const withoutOverlap = split(source, 7, 0);

      expect(withoutOverlap.join('')).toBe(source);

      const withOverlap = split(source, 7, 2);

      // The overlap window starts mid-source, so chunks no longer rejoin, but
      // every one of them is still a real slice holding the literal U+FFFD.
      for (const chunk of withOverlap) {
        expect(source).toContain(chunk);
      }
      expect(withOverlap.some(chunk => chunk.includes(REPLACEMENT_CHAR))).toBe(true);

      // A one-token window is enough for these sources: U+FFFD is a single token.
      expect(split(source, 1, 0).join('')).toBe(source);
    });

    it('does not confuse a literal U+FFFD with a character split by a window', () => {
      const source = 'before\uFFFDafter👋🏽'.repeat(12);

      const withoutOverlap = split(source, 7, 0);

      expect(withoutOverlap.join('')).toBe(source);
      expect(withoutOverlap.filter(chunk => chunk.includes(REPLACEMENT_CHAR)).length).toBeGreaterThan(0);

      const withOverlap = split(source, 7, 2);

      for (const chunk of withOverlap) {
        expect(source).toContain(chunk);
      }
    });
  });

  it('throws instead of emitting a corrupt chunk when maxSize cannot hold one character', () => {
    // 👋 is three cl100k_base tokens, so a one-token window is always partial.
    const source = 'a👋b'.repeat(4);

    expect(() => split(source, 1, 0)).toThrow(/maxSize/);
    expect(() => split(source, 1, 0)).toThrow(/increase/i);
  });

  it('walks a large mixed-script input in linear time', () => {
    // The start-of-window retry loop is bounded by the overlap, so a long input
    // must not turn into a quadratic scan. Text is user-controlled in length.
    const source = 'English 中文 हिन्दी 日本語 👋🏽🌍🚀🧪 नमस्ते こんにちは 你好\n'.repeat(4_000);

    expect(source.length).toBeGreaterThan(150_000);

    const started = performance.now();
    const chunks = split(source, 64, 8);
    const elapsed = performance.now() - started;

    expect(chunks.filter(chunk => chunk.includes(REPLACEMENT_CHAR))).toEqual([]);
    expect(chunks.join('')).not.toBe(source);
    expect(elapsed).toBeLessThan(5_000);
  }, 15_000);

  it('leaves ASCII chunk boundaries untouched', () => {
    // Captured from the implementation before the Unicode fix. ASCII text can
    // never split a character, so the fix must not move any boundary (note the
    // leading space on every other chunk - the windows are not trimmed).
    const source = 'The quick brown fox jumps over the lazy dog. '.repeat(4);

    expect(split(source, 7, 2)).toEqual([
      'The quick brown fox jumps over the',
      ' over the lazy dog. The quick',
      ' The quick brown fox jumps over the',
      ' over the lazy dog. The quick',
      ' The quick brown fox jumps over the',
      ' over the lazy dog. The quick',
      ' The quick brown fox jumps over the',
      ' over the lazy dog. ',
    ]);
  });
});
