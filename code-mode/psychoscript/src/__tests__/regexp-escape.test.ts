import { describe, expect, it } from 'vitest';
import { escapeRegExp } from '../regexp-escape';

const native = (RegExp as { escape?: (value: string) => string }).escape;

const samples = [
  '',
  'a.b',
  '1+1=2',
  'foo bar',
  '\t\n\v\f\r',
  '^$\\.*+?()[]{}|/',
  ',-=<>#&!%:;@~\'`"',
  '_underscore',
  'Zebra',
  '\u00a0\u2028\u2029\ufeff\u3000\u1680',
  '\ud800lone\udc00',
  '😀 emoji',
  'ünïcödé',
  'a\u0000b',
];

describe('escapeRegExp', () => {
  it.skipIf(!native)('matches the native RegExp.escape on samples and every BMP code point', () => {
    for (const sample of samples) expect(escapeRegExp(sample)).toBe(native!(sample));
    for (let codePoint = 0; codePoint <= 0xffff; codePoint++) {
      const char = String.fromCharCode(codePoint);
      expect(escapeRegExp(char)).toBe(native!(char));
      expect(escapeRegExp(`x${char}`)).toBe(native!(`x${char}`));
    }
  });

  it('produces a pattern that matches the input literally', () => {
    for (const sample of samples) {
      expect(new RegExp(`^${escapeRegExp(sample)}$`).test(sample)).toBe(true);
    }
  });
});
