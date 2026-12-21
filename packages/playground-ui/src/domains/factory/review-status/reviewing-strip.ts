/**
 * The animation Factory's review-status comment shows while a review runs: one line of a diff in Commit Mono, at
 * GitHub's code size, swept by a brand-green caret. Two lines get a review squiggle once the caret has passed and
 * lose it before the next pass, so the loop has no seam.
 * Pure canvas drawing with no imports: `scripts/generate-factory-review-assets.mjs` renders it to
 * `./assets/reviewing-{light,dark}.gif`, which Factory links from `main`. Keep the names and the size stable.
 */
export type ReviewingStripTheme = 'light' | 'dark';

export const REVIEWING_STRIP_THEMES: readonly ReviewingStripTheme[] = ['light', 'dark'];

/** Drawn at 2x; the comment displays it at half this width. One loop is `seconds` long at `fps`. */
export const REVIEWING_STRIP = { width: 640, height: 36, fontSize: 24, seconds: 3.2, fps: 20 } as const;

/** `+` added, `-` removed, `.` context. */
export const REVIEWING_STRIP_DIFF = '....+++.....---.....-.....+.....++..+++.....';
/** Columns that get a review squiggle once the caret has passed them. */
export const REVIEWING_STRIP_FINDINGS: readonly number[] = [13, 33];

interface ReviewingStripPalette {
  /** The theme's page colour: GIF transparency is binary, so edges are blended against it. */
  background: string;
  context: string;
  added: string;
  removed: string;
  finding: string;
  scan: string;
}

// GitHub's diff and attention colours so the line reads as part of the review; the caret is Mastra's brand green
// (`--color-brand-green` on dark, `--green-700` on light, where the brand tone is too pale).
export const REVIEWING_STRIP_PALETTES: Record<ReviewingStripTheme, ReviewingStripPalette> = {
  light: {
    background: '#ffffff',
    context: '#818b98',
    added: '#1a7f37',
    removed: '#d1242f',
    finding: '#9a6700',
    scan: '#016e30',
  },
  dark: {
    background: '#0d1117',
    context: '#656c76',
    added: '#3fb950',
    removed: '#f85149',
    finding: '#d29922',
    scan: '#7aff78',
  },
};

/** Every colour the strip draws with, for the generator's palette. */
export function reviewingStripInks(theme: ReviewingStripTheme): string[] {
  const { context, added, removed, finding, scan } = REVIEWING_STRIP_PALETTES[theme];
  return [context, added, removed, finding, scan];
}

export const reviewingStripFrameCount = () => Math.round(REVIEWING_STRIP.seconds * REVIEWING_STRIP.fps);

function withAlpha(hex: string, alpha: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${alpha})`;
}

/** Draws frame `index` of the loop on a transparent `REVIEWING_STRIP` canvas. */
export function drawReviewingStrip(
  ctx: CanvasRenderingContext2D,
  index: number,
  theme: ReviewingStripTheme,
  monoFont: string,
) {
  const palette = REVIEWING_STRIP_PALETTES[theme];
  const size = REVIEWING_STRIP.fontSize;
  ctx.font = `400 ${size}px ${monoFont}`;
  const advance = ctx.measureText('0').width;
  const columns = REVIEWING_STRIP_DIFF.length;
  const lineWidth = advance * columns;
  // The caret runs a little past both ends, so each pass starts and ends off the line.
  const span = lineWidth + advance * 6;
  const caret = (index / reviewingStripFrameCount()) * span - advance * 3;
  const baseline = size * 1.05;

  [...REVIEWING_STRIP_DIFF].forEach((mark, column) => {
    const left = column * advance;
    let behind = caret - (left + advance / 2);
    if (behind < 0) behind += span;
    // The trail behind the caret uses whole colours, never blends: a GIF palette has no room for every red-to-green mix.
    const trail = behind < span - advance * 2 ? behind / advance : Infinity;
    const base = mark === '+' ? palette.added : mark === '-' ? palette.removed : palette.context;
    const glyph = mark === '.' ? '·' : mark;
    ctx.font = `${trail < 1.5 ? 700 : 400} ${size}px ${monoFont}`;
    ctx.fillStyle = trail < 4 ? palette.scan : base;
    ctx.fillText(glyph, left + (advance - ctx.measureText(glyph).width) / 2, baseline);

    if (!REVIEWING_STRIP_FINDINGS.includes(column)) return;
    const life = behind / span;
    const alpha = life < 0.05 ? life / 0.05 : life > 0.8 ? Math.max(0, 1 - (life - 0.8) / 0.12) : 1;
    if (alpha <= 0.02) return;
    ctx.strokeStyle = withAlpha(palette.finding, alpha);
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let step = 0; step <= 12; step++) {
      const x = left + 1 + (step / 12) * (advance - 2);
      const y = baseline + 7 + (step % 2 ? 2 : -1);
      if (step === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  });

  if (caret <= -advance || caret >= lineWidth + advance) return;
  ctx.fillStyle = palette.scan;
  ctx.fillRect(Math.round(caret), 3, 3, size + 6);
}
