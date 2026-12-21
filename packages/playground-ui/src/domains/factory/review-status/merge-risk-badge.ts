/**
 * The merge-risk badge Factory adds to its GitHub reviews (`source_control_review_change_request`).
 * Pure canvas drawing with no imports: `scripts/generate-factory-review-assets.mjs` renders it to the PNGs in
 * `./assets`, which the review links from `main`. Keep the file names and the 2x size stable: deployed factories
 * point at them.
 */
export type MergeRiskLevel = 1 | 2 | 3 | 4 | 5;
export type ReviewAssetTheme = 'light' | 'dark';

export const MERGE_RISK_LEVELS: readonly MergeRiskLevel[] = [1, 2, 3, 4, 5];
export const REVIEW_ASSET_THEMES: readonly ReviewAssetTheme[] = ['light', 'dark'];

/** 5 is the safest change, like a review score; the label names the risk. */
export const MERGE_RISK_LABELS: Record<MergeRiskLevel, string> = {
  5: 'Minimal',
  4: 'Low',
  3: 'Moderate',
  2: 'High',
  1: 'Critical',
};

/** Drawn at 2x; reviews display it at half this width. */
export const MERGE_RISK_BADGE_SIZE = { width: 520, height: 96 } as const;

interface ReviewAssetPalette {
  foreground: string;
  muted: string;
  track: string;
  level: Record<MergeRiskLevel, string>;
}

// GitHub's neutrals so the badge reads as part of the review; Mastra's brand colours for the level
// (`--color-brand-*` on dark, `--green-700` and darker accents on light, where the brand tones are too pale).
export const REVIEW_ASSET_PALETTES: Record<ReviewAssetTheme, ReviewAssetPalette> = {
  light: {
    foreground: '#1f2328',
    muted: '#59636e',
    track: '#d1d9e0',
    level: { 5: '#016e30', 4: '#016e30', 3: '#9a6700', 2: '#bc4c00', 1: '#d1242f' },
  },
  dark: {
    foreground: '#f0f6fc',
    muted: '#9198a1',
    track: '#3d444d',
    level: { 5: '#7aff78', 4: '#7aff78', 3: '#e7e67b', 2: '#fdac53', 1: '#ff4758' },
  },
};

export interface ReviewAssetFonts {
  /** Commit Mono, as loaded by the caller. */
  mono: string;
  /** Mona Sans, as loaded by the caller. */
  sans: string;
}

const RING_GAP = (14 * Math.PI) / 180;

/** Five arcs starting at twelve o'clock, the same ring the review-in-progress animation spins. */
export function drawRiskRing(
  ctx: CanvasRenderingContext2D,
  center: readonly [number, number],
  radius: number,
  width: number,
  colorFor: (segment: number) => string,
) {
  for (let segment = 0; segment < 5; segment++) {
    const start = -Math.PI / 2 + (segment * Math.PI * 2) / 5 + RING_GAP / 2;
    const end = -Math.PI / 2 + ((segment + 1) * Math.PI * 2) / 5 - RING_GAP / 2;
    ctx.beginPath();
    ctx.arc(center[0], center[1], radius, start, end);
    ctx.strokeStyle = colorFor(segment);
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.stroke();
  }
}

/** Draws one badge on a transparent `MERGE_RISK_BADGE_SIZE` canvas. */
export function drawMergeRiskBadge(
  ctx: CanvasRenderingContext2D,
  level: MergeRiskLevel,
  theme: ReviewAssetTheme,
  fonts: ReviewAssetFonts,
) {
  const palette = REVIEW_ASSET_PALETTES[theme];
  const center = [48, 48] as const;
  drawRiskRing(ctx, center, 36, 7, segment => (segment < level ? palette.level[level] : palette.track));

  const digit = String(level);
  ctx.fillStyle = palette.foreground;
  ctx.font = `700 34px ${fonts.mono}`;
  ctx.textBaseline = 'middle';
  ctx.fillText(digit, center[0] - ctx.measureText(digit).width / 2, center[1] + 2);

  ctx.textBaseline = 'alphabetic';
  ctx.font = `600 30px ${fonts.sans}`;
  ctx.fillText(`${MERGE_RISK_LABELS[level]} merge risk`, 112, 46);
  ctx.fillStyle = palette.muted;
  ctx.font = `400 22px ${fonts.mono}`;
  ctx.fillText(`${level}/5 · Mastra Factory`, 112, 80);
}
