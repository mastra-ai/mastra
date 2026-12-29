import type { ReviewAssetTheme } from './review-picture';

/** Factory's merge-risk levels, scored like a review: 5 is the least risky. */
export const MERGE_RISK_LEVELS = [1, 2, 3, 4, 5] as const;
export type MergeRiskLevel = (typeof MERGE_RISK_LEVELS)[number];

/**
 * The five dashes under the factory in a published review, above the words "Merge risk low". They span the factory's
 * width. The words carry the level; the meter shows how much risk there is, so more dashes light up as the risk grows.
 * The size is in CSS pixels; the files are drawn at twice that.
 */
export const MERGE_RISK_METER = { width: 204, height: 8, scale: 2 } as const;

const DASH = { width: 36, height: 5, gap: 6 } as const;

const PALETTES = {
  light: { off: '#d1d9e0', on: '#59636e', warn: '#d9822b' },
  dark: { off: '#3d444d', on: '#b7bdc8', warn: '#ffab33' },
} as const;

/** Only high and critical risk leave the neutral grey. */
const WARN_FROM = 4;

export function drawMergeRiskMeter(ctx: CanvasRenderingContext2D, level: MergeRiskLevel, theme: ReviewAssetTheme) {
  const lit = 6 - level;
  const colors = PALETTES[theme];
  ctx.clearRect(0, 0, MERGE_RISK_METER.width, MERGE_RISK_METER.height);
  for (let dash = 0; dash < 5; dash++) {
    ctx.fillStyle = dash >= lit ? colors.off : lit >= WARN_FROM ? colors.warn : colors.on;
    ctx.beginPath();
    ctx.roundRect(dash * (DASH.width + DASH.gap), 0, DASH.width, DASH.height, DASH.height / 2);
    ctx.fill();
  }
}
