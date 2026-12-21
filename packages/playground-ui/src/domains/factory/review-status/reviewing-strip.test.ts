import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  REVIEWING_STRIP,
  REVIEWING_STRIP_DIFF,
  REVIEWING_STRIP_FINDINGS,
  REVIEWING_STRIP_THEMES,
} from './reviewing-strip';

// Factory's review-status comment links these files from `main` by name and displays them at half their width.
describe('reviewing strip assets', () => {
  for (const theme of REVIEWING_STRIP_THEMES) {
    it(`ships reviewing-${theme}.gif at the 2x size and within the size budget`, () => {
      const gif = readFileSync(join(__dirname, 'assets', `reviewing-${theme}.gif`));
      expect(gif.subarray(0, 6).toString('ascii')).toBe('GIF89a');
      expect(gif.readUInt16LE(6)).toBe(REVIEWING_STRIP.width);
      expect(gif.readUInt16LE(8)).toBe(REVIEWING_STRIP.height);
      expect(gif.length).toBeLessThan(120 * 1024);
    });
  }

  it('only flags changed lines as findings', () => {
    for (const column of REVIEWING_STRIP_FINDINGS) expect(['+', '-']).toContain(REVIEWING_STRIP_DIFF[column]);
  });
});
