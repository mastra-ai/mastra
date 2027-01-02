import { describe, expect, it } from 'vitest';

import { splitMessage } from './split-message.js';

describe('splitMessage', () => {
  it('leaves 2,000 characters alone and splits 2,001', () => {
    expect(splitMessage('a'.repeat(2000))).toEqual(['a'.repeat(2000)]);
    const parts = splitMessage('a'.repeat(2001));
    expect(parts).toHaveLength(2);
    expect(parts.join('')).toBe('a'.repeat(2001));
  });

  it('splits between lines, in order and without losing one', () => {
    const lines = Array.from({ length: 300 }, (_, i) => `- point number ${i}`);
    const parts = splitMessage(lines.join('\n'));
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.every(part => part.length <= 2000)).toBe(true);
    expect(parts.join('\n')).toBe(lines.join('\n'));
  });

  it('adds no line break to a line it cuts', () => {
    const text = `${'words '.repeat(325)}end\n${'next '.repeat(20)}`.trimEnd();
    const parts = splitMessage(text);
    expect(parts.join('')).toBe(text);
    expect(parts[0]).toMatch(/ $/);
  });

  it('leaves out a message of only spaces, which Discord refuses', () => {
    const parts = splitMessage(`start${' '.repeat(5000)}end`);
    expect(parts.map(part => part.trim())).toEqual(['start', 'end']);
  });

  it('always returns a message, or an edit to blank text would delete what is there', () => {
    expect(splitMessage(' '.repeat(3000))).toHaveLength(1);
  });

  // Takes milliseconds. Searching the whole line for each cut took 19 seconds or more.
  it.each(['[', '[x]('])('splits a very long line of unfinished links ("%s") in good time', unfinished => {
    const text = unfinished.repeat(100_000 / unfinished.length);
    const start = performance.now();
    expect(splitMessage(text).join('')).toBe(text);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it('closes and reopens a code block wherever the split falls in it', () => {
    const code = Array.from({ length: 40 }, (_, i) => `const value${i} = ${'1'.repeat(i)};`);
    // Every place a message can end: before, in and after the block.
    for (let length = 1; length <= 2000; length++) {
      const intro = 'i'.repeat(length).replace(/(.{100})/g, '$1\n');
      const parts = splitMessage(`${intro}\n\`\`\`ts\n${code.join('\n')}\n\`\`\`\nThe end.`);
      for (const part of parts) {
        expect(part.length).toBeLessThanOrEqual(2000);
        expect(part.split('```').length % 2).toBe(1);
        expect(part).not.toMatch(/```ts\n```/);
      }
      const blocks = [...parts.join('\n').matchAll(/```ts\n(.*?)\n```/gs)].map(([, block]) => block);
      expect(blocks.join('\n')).toBe(code.join('\n'));
      expect(parts.at(-1)).toMatch(/The end\.$/);
    }
  });

  it.each([
    [
      'a link with spaces in its text',
      'word '.repeat(378),
      `[the full report of the run](https://x.io/${'r'.repeat(200)})`,
    ],
    ['a link in text without spaces', '报'.repeat(1850), `https://x.io/${'r'.repeat(200)}`],
    ['a mention in text without spaces', '报'.repeat(1890), '<@123456789012345678>'],
    ['a link without a preview', '报'.repeat(1850), `<https://x.io/${'r'.repeat(200)}>`],
    ['inline code', 'word '.repeat(378), `\`pnpm --filter ./packages/core test\``],
    ['an emoji made of several characters', 'a'.repeat(1897), '👩‍👩‍👧‍👦'],
  ])('keeps %s in one message', (_what, before, whole) => {
    const text = `${before}${whole} ${'after '.repeat(50)}`.trimEnd();
    const parts = splitMessage(text);
    expect(parts).toHaveLength(2);
    expect(parts.join('')).toBe(text);
    expect(parts.some(part => part.includes(whole))).toBe(true);
  });
});
