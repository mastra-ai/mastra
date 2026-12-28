import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MERGE_RISK_LEVELS, MERGE_RISK_METER } from './merge-risk-meter';
import { REVIEW_ASSET_THEMES, REVIEW_PICTURE, REVIEW_PICTURE_STATES } from './review-picture';

/** The size a PNG declares and, when it is animated, how often it plays (0 is forever). */
function readPng(name: string) {
  const png = readFileSync(join(__dirname, 'assets', name));
  expect(png.subarray(1, 4).toString('latin1')).toBe('PNG');
  let plays: number | undefined;
  for (let at = 8; at < png.length; at += png.readUInt32BE(at) + 12)
    if (png.toString('latin1', at + 4, at + 8) === 'acTL') plays = png.readUInt32BE(at + 12);
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20), bytes: png.length, plays };
}

// Factory links these files from `main` by name in every review it posts, so a missing, resized or endlessly looping
// one shows up on pull requests that were reviewed long ago.
describe.each(REVIEW_ASSET_THEMES)('review assets for the %s theme', theme => {
  const pictureSize = {
    width: REVIEW_PICTURE.width * REVIEW_PICTURE.scale,
    height: REVIEW_PICTURE.height * REVIEW_PICTURE.scale,
  };

  it.each(REVIEW_PICTURE_STATES)('ships the %s picture: a verdict plays once, the working factory loops', state => {
    const png = readPng(`review-${state}-${theme}.png`);
    expect(png).toMatchObject({ ...pictureSize, plays: state === 'working' ? 0 : 1 });
    expect(png.bytes).toBeLessThan(400 * 1024);
  });

  it('ships a still working factory for reduced motion', () => {
    expect(readPng(`review-working-still-${theme}.png`)).toMatchObject({ ...pictureSize, plays: undefined });
  });

  it.each(MERGE_RISK_LEVELS)('ships the merge-risk meter for level %i', level => {
    expect(readPng(`merge-risk-${level}-${theme}.png`)).toMatchObject({
      width: MERGE_RISK_METER.width * MERGE_RISK_METER.scale,
      height: MERGE_RISK_METER.height * MERGE_RISK_METER.scale,
    });
  });
});
