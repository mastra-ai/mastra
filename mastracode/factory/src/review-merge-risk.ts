import { z } from 'zod';
import { ACTOR_ATTRIBUTION_LINE } from './review-verdict.js';

/**
 * Where the merge-risk badges are served from: `merge-risk-<level>-<light|dark>.png`, five levels in two themes,
 * drawn at twice {@link MERGE_RISK_BADGE_WIDTH} in playground-ui's factory domain. Older Factories keep pointing at
 * these paths on `main`, so a redesign keeps the file names.
 */
export const DEFAULT_MERGE_RISK_BADGE_BASE_URL =
  'https://raw.githubusercontent.com/mastra-ai/mastra/main/packages/playground-ui/src/domains/factory/review-status/assets';

/** The badge's display width in CSS pixels. */
export const MERGE_RISK_BADGE_WIDTH = 260;

/**
 * How risky merging a change is, judged on the change itself rather than on what the review found. Higher is safer,
 * like a review score: 5 is the least risky.
 */
export const MERGE_RISK_LEVELS = {
  5: { label: 'Minimal', meaning: 'docs or tests only' },
  4: { label: 'Low', meaning: 'local, well tested, and easy to revert' },
  3: { label: 'Moderate', meaning: 'shared code, a public API, or several packages' },
  2: { label: 'High', meaning: 'a migration, auth, billing, concurrency, or hard to revert' },
  1: { label: 'Critical', meaning: 'an irreversible data change, or large impact with weak verification' },
} as const;

export type MergeRiskLevel = keyof typeof MERGE_RISK_LEVELS;

const LEVEL_GUIDE = ([5, 4, 3, 2, 1] as const)
  .map(level => `${level} ${MERGE_RISK_LEVELS[level].label}: ${MERGE_RISK_LEVELS[level].meaning}`)
  .join('; ');

export const mergeRiskSchema = z.object({
  level: z
    .number()
    .int()
    .min(1)
    .max(5)
    .describe(`1 to 5, higher is safer. ${LEVEL_GUIDE}. Rate the change, not the findings.`),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(280)
    .regex(/^[^\r\n\u2028\u2029]*$/, 'The merge-risk reason must be a single line.')
    .describe('One line, at most 280 characters: what about the change sets this level.'),
});

export type MergeRisk = z.infer<typeof mergeRiskSchema>;

/** The badge base URL: `FACTORY_MERGE_RISK_BADGE_BASE_URL` when it is an http(s) URL, else the repository's. */
export function mergeRiskBadgeBaseUrl(env: Record<string, string | undefined>): string {
  const configured = env.FACTORY_MERGE_RISK_BADGE_BASE_URL?.trim().replace(/\/+$/, '');
  if (!configured || /["'<>\s]/.test(configured)) return DEFAULT_MERGE_RISK_BADGE_BASE_URL;
  try {
    const { protocol } = new URL(configured);
    return protocol === 'https:' || protocol === 'http:' ? configured : DEFAULT_MERGE_RISK_BADGE_BASE_URL;
  } catch {
    return DEFAULT_MERGE_RISK_BADGE_BASE_URL;
  }
}

/**
 * Escapes the characters that would let a one-line reason turn into markup: emphasis, code, links, HTML, tables,
 * headings, entities, and a leading list or quote marker. GitHub and GitLab both drop the backslashes when rendering.
 */
export function plainMarkdownLine(text: string): string {
  return text
    .replace(/[\\`*_[\]<>|~#&]/g, '\\$&')
    .replace(/^([-+=])/, '\\$1')
    .replace(/^(\d+)([.)])/, '$1\\$2');
}

/**
 * The merge-risk block a review verdict carries: on GitHub a light/dark badge image and the reason under it, elsewhere
 * one line of text.
 */
export function renderMergeRiskBadge({
  level,
  reason,
  provider,
  baseUrl = DEFAULT_MERGE_RISK_BADGE_BASE_URL,
}: MergeRisk & { provider: string; baseUrl?: string }): string {
  const { label } = MERGE_RISK_LEVELS[level as MergeRiskLevel];
  const title = `Merge risk: ${label} (${level}/5)`;
  const text = plainMarkdownLine(reason.trim());
  if (provider !== 'github') return `**${title}.** ${text}`;
  const image = (theme: 'light' | 'dark') => `${baseUrl}/merge-risk-${level}-${theme}.png`;
  return [
    `<picture><source media="(prefers-color-scheme: dark)" srcset="${image('dark')}"><img alt="${title}" src="${image('light')}" width="${MERGE_RISK_BADGE_WIDTH}"></picture>`,
    '',
    text,
  ].join('\n');
}

const VERDICT_LINE = /^[\s*_#>]*verdict\b/i;
const REVIEWED_HEAD_LINE = /^[\s*_>-]*reviewed head[*_]*:/i;

/**
 * Puts the merge-risk block right after the body's `Verdict:` and `Reviewed head:` lines, which Factory parses and must
 * stay first, and after a quote attached to them, with a blank line on each side so the badge renders as its own block.
 * A body without a leading verdict gets the block on top.
 */
export function withMergeRiskBadge(body: string | undefined, badge: string): string {
  const lines = (body ?? '').split('\n');
  const nextLine = (from: number) => {
    for (let i = from; i < lines.length; i++) if (lines[i]!.trim()) return i;
    return -1;
  };
  let verdict = nextLine(0);
  if (verdict !== -1 && ACTOR_ATTRIBUTION_LINE.test(lines[verdict]!.trim())) verdict = nextLine(verdict + 1);
  let at = 0;
  if (verdict !== -1 && VERDICT_LINE.test(lines[verdict]!)) {
    at = verdict + 1;
    const head = nextLine(at);
    if (head !== -1 && REVIEWED_HEAD_LINE.test(lines[head]!)) at = head + 1;
    // A quote attached to those lines (the misconfiguration warning) stays with them.
    while (at < lines.length && lines[at]!.trim().startsWith('>')) at++;
  }
  const before = lines.slice(0, at);
  const after = lines.slice(at);
  while (after.length > 0 && !after[0]!.trim()) after.shift();
  return [...before, ...(before.length > 0 ? [''] : []), badge, ...(after.length > 0 ? ['', ...after] : [])].join('\n');
}
