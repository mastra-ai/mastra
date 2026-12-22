import { InvalidArgumentError } from 'commander';
import { describe, expect, it } from 'vitest';

import { parsePositiveWholeNumber, parseWholeNumber } from './utils';

describe('CLI option parsers', () => {
  it('accepts non-negative whole numbers and rejects everything else', () => {
    expect(parseWholeNumber('0')).toBe(0);
    expect(parseWholeNumber('42')).toBe(42);
    expect(parseWholeNumber(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    for (const invalid of ['-1', '1.5', '1e2', ' 1', 'abc', '', '9007199254740992', '9'.repeat(400)]) {
      expect(() => parseWholeNumber(invalid)).toThrow(InvalidArgumentError);
    }
  });

  it('requires positive whole numbers for 1-based options', () => {
    expect(parsePositiveWholeNumber('1')).toBe(1);
    expect(() => parsePositiveWholeNumber('0')).toThrow(InvalidArgumentError);
    expect(() => parsePositiveWholeNumber('no')).toThrow(InvalidArgumentError);
  });
});
