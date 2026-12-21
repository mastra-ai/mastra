import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MERGE_RISK_BADGE_SIZE, MERGE_RISK_LEVELS, REVIEW_ASSET_THEMES } from './merge-risk-badge';

// Factory reviews link these files from `main` by name; a missing or resized one breaks every review that cites it.
describe('merge-risk badge assets', () => {
  for (const theme of REVIEW_ASSET_THEMES) {
    for (const level of MERGE_RISK_LEVELS) {
      it(`ships merge-risk-${level}-${theme}.png at the 2x size`, () => {
        const png = readFileSync(join(__dirname, 'assets', `merge-risk-${level}-${theme}.png`));
        expect(png.subarray(1, 4).toString('ascii')).toBe('PNG');
        expect(png.readUInt32BE(16)).toBe(MERGE_RISK_BADGE_SIZE.width);
        expect(png.readUInt32BE(20)).toBe(MERGE_RISK_BADGE_SIZE.height);
      });
    }
  }
});
