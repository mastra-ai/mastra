import { estimateTokenCount } from 'tokenx';
import { describe, expect, it, vi } from 'vitest';

import { safeSlice } from '../string-utils';
import { truncateStringByTokens } from '../tool-result-helpers';

// Count how many characters the synchronous tokenizer is asked to process. tokenx
// allocates per word, so this is what turns a big tool result into a multi-second stall.
const tokenizedChars = vi.hoisted(() => ({ total: 0 }));
vi.mock('tokenx', async importOriginal => {
  const actual = await importOriginal<typeof import('tokenx')>();
  return {
    ...actual,
    estimateTokenCount: (text: string) => {
      tokenizedChars.total += text.length;
      return actual.estimateTokenCount(text);
    },
  };
});

/** The implementation before the fix: exact, but it tokenizes the whole text ~25 times. */
function referenceTruncate(text: string, maxTokens: number): string {
  if (!text || maxTokens <= 0) return '';
  const totalTokens = estimateTokenCount(text);
  if (totalTokens <= maxTokens) return text;
  const build = (end: number) => {
    const visible = safeSlice(text, end);
    return `${visible}\n... [truncated ~${totalTokens - estimateTokenCount(visible)} tokens]`;
  };
  let low = 0;
  let high = text.length;
  let best = build(0);
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = build(mid);
    if (estimateTokenCount(candidate) <= maxTokens) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

function prose(chars: number): string {
  const words = ['alpha', 'beta', 'gamma', 'delta', 'tool', 'result', 'path/to/file.ts:12', '{"key":"value"}', '42'];
  let out = '';
  for (let i = 0; out.length < chars; i++) out += words[(i * 7 + (i % 5)) % words.length] + (i % 11 === 0 ? '\n' : ' ');
  return out;
}

function untokenized<T>(fn: () => T): { result: T; chars: number; ms: number } {
  tokenizedChars.total = 0;
  const start = performance.now();
  const result = fn();
  return { result, chars: tokenizedChars.total, ms: performance.now() - start };
}

describe('truncateStringByTokens on large input', () => {
  it('does not hand a 30 MB tool result to the tokenizer', () => {
    const text = prose(30_000_000);
    const { result, chars, ms } = untokenized(() => truncateStringByTokens(text, 5_000));

    expect(estimateTokenCount(result)).toBeLessThanOrEqual(5_000);
    expect(result).toMatch(/\n\.\.\. \[truncated ~\d+ tokens\]$/);
    // Bounded by the budget, not by the input: a few hundred KB at most.
    expect(chars).toBeLessThan(5_000_000);
    expect(ms).toBeLessThan(1_000);
  });

  it('keeps the same visible text the exact algorithm keeps, with a close token count', () => {
    for (const text of [
      prose(2_000_000),
      JSON.stringify({ rows: Array.from({ length: 60_000 }, (_, i) => ({ i, s: `row ${i}` })) }),
      // Object tool results reach the observer pretty-printed, so indentation counts too.
      JSON.stringify({ rows: Array.from({ length: 20_000 }, (_, i) => ({ i, s: `row ${i}` })) }, null, 2),
    ]) {
      const exact = referenceTruncate(text, 5_000);
      const fast = truncateStringByTokens(text, 5_000);

      const split = (s: string) => {
        const at = s.lastIndexOf('\n... [truncated ~');
        return { visible: s.slice(0, at), tokens: Number(/~(\d+) tokens/.exec(s.slice(at))![1]) };
      };
      const a = split(exact);
      const b = split(fast);
      expect(b.visible).toBe(a.visible);
      expect(Math.abs(b.tokens - a.tokens) / a.tokens).toBeLessThan(0.05);
    }
  });

  it('is identical to the exact algorithm for inputs the old code handled quickly', () => {
    for (const size of [100, 20_000, 150_000]) {
      const text = prose(size);
      expect(truncateStringByTokens(text, 5_000)).toBe(referenceTruncate(text, 5_000));
    }
    expect(truncateStringByTokens('short', 5_000)).toBe('short');
    expect(truncateStringByTokens('', 5_000)).toBe('');
    expect(truncateStringByTokens('text', 0)).toBe('');
  });

  it('stays bounded for one huge unbroken string', () => {
    const { result, chars, ms } = untokenized(() => truncateStringByTokens('a'.repeat(30_000_000), 5_000));
    expect(estimateTokenCount(result)).toBeLessThanOrEqual(5_000);
    expect(chars).toBeLessThan(5_000_000);
    expect(ms).toBeLessThan(1_000);
  });

  it('stays fast on whitespace padding, which tokenizes as a single segment', () => {
    const padded = `${'x'.repeat(100)}${' '.repeat(30_000_000)}${'y'.repeat(100)}`;
    const { result, ms } = untokenized(() => truncateStringByTokens(padded, 5_000));
    expect(result).toBe(padded);
    expect(ms).toBeLessThan(1_000);
  });

  it('keeps useful text that follows a run of leading whitespace', () => {
    // At 500 tokens the published head capped the window at 12,000 chars, all of them spaces here.
    const text = `${' '.repeat(20_000)}${prose(300_000)}`;
    const result = truncateStringByTokens(text, 500);
    const visible = result.slice(0, result.lastIndexOf('\n... [truncated'));

    expect(visible.trim().length).toBeGreaterThan(1_000);
    expect(estimateTokenCount(result)).toBeLessThanOrEqual(500);
    expect(visible).toBe(referenceTruncate(text, 500).replace(/\n\.\.\. \[truncated ~\d+ tokens\]$/, ''));
  });

  it('returns space-padded output that fits the budget unchanged', () => {
    const text = Array.from({ length: 1_400 }, (_, i) => `$ line ${i}`.padEnd(200) + '\n').join('');
    expect(text.length).toBeGreaterThan(256 * 1024);
    expect(estimateTokenCount(text)).toBeLessThanOrEqual(8_000);
    expect(truncateStringByTokens(text, 8_000)).toBe(text);
  });

  it('keeps as many lines of space-padded command output as the exact search', () => {
    const text = Array.from({ length: 30_000 }, (_, i) => `$ line ${i}`.padEnd(200) + '\n').join('');
    const result = truncateStringByTokens(text, 5_000);

    expect(result.match(/^\$ line \d+/gm)).toHaveLength(1_498);
    expect(result).toBe(referenceTruncate(text, 5_000));
  });

  it('keeps tokenx at no fewer than one token per 8 non-whitespace chars, which the scan window relies on', () => {
    const samples = [
      'a'.repeat(100_000),
      '1234567890'.repeat(10_000),
      '-=+*#'.repeat(20_000),
      prose(200_000),
      '日本語のテキスト漢字'.repeat(10_000),
      'Привет мир это пример текста'.repeat(5_000),
      'naïve café résumé '.repeat(5_000),
      '😀'.repeat(50_000),
    ];
    for (const sample of samples) {
      const nonWhitespace = sample.replace(/\s/g, '').length;
      expect(estimateTokenCount(sample)).toBeGreaterThanOrEqual(Math.floor(nonWhitespace / 8));
    }
  });

  it('never splits a surrogate pair', () => {
    const text = '😀'.repeat(8_000_000);
    const result = truncateStringByTokens(text, 5_000);
    const visible = result.slice(0, result.lastIndexOf('\n... [truncated'));
    expect(visible.length % 2).toBe(0);
    expect(visible).toBe(visible.normalize());
    expect(visible.endsWith('😀')).toBe(true);
  });

  it('tokenizes long leading padding once, not once per search step', () => {
    // Factory review on #31297: column-aligned output behind a large padding run made every binary-search
    // probe re-tokenize the whole run, so 2.2 MB of input cost ~30 MB of tokenizer work.
    const padding = ' '.repeat(2_000_000);
    const rows = Array.from({ length: 10_000 }, (_, i) => `row ${i}: completed task\n`).join('');
    const text = padding + rows;
    const { result, chars } = untokenized(() => truncateStringByTokens(text, 500));

    expect(result.startsWith(`${padding}row 0: completed task\n`)).toBe(true);
    expect(result).toMatch(/\n\.\.\. \[truncated ~\d+ tokens\]$/);
    expect(estimateTokenCount(result)).toBeLessThanOrEqual(500);
    expect(chars).toBeLessThan(text.length);
  });

  it('counts text around long whitespace runs exactly like the tokenizer', () => {
    const runs = [
      ' '.repeat(40_000),
      '\n'.repeat(3_000),
      `${' '.repeat(5_000)}\n${' '.repeat(5_000)}`,
      `${'\t'.repeat(2_000)}\n`,
      '\u00a0'.repeat(4_000),
      `\n${' '.repeat(3_000)}`,
    ];
    for (const run of runs) {
      for (const text of [
        `${run}${prose(20_000)}`,
        `${prose(2_000)}${run}${prose(20_000)}`,
        `${prose(1_000)}.${run}x${run}${prose(20_000)}`,
        `${prose(3_000)}${run}`,
      ]) {
        for (const maxTokens of [1, 100, 500]) {
          expect(truncateStringByTokens(text, maxTokens)).toBe(referenceTruncate(text, maxTokens));
        }
      }
    }
  });
});
