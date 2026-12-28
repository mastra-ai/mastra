import { z } from 'zod';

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

/**
 * Inline code and the bare URLs GitHub links, which render as written: a backslash would show up in them. GitHub leaves
 * closing punctuation out of a link. It links a host only when its last two parts have no underscore, and `www.` only at
 * the start of a word, so neither `https://*.example.com` nor `www._name_` is one.
 */
const INLINE_CODE = /(?<!`)`[^`]+`(?!`)/;
const HOST = /(?:(?:[\p{L}\p{N}_-]+\.)*[\p{L}\p{N}-]+\.[\p{L}\p{N}-]+|[\p{L}\p{N}-]+)(?!\.?[\p{L}\p{N}_-])/u;
const LINK_START = new RegExp(
  `(?:(?<![a-z])https?://(?!-)|(?<![^\\s*_~(])(?=www\\.[\\p{L}\\p{N}_-]))(?=${HOST.source})`,
  'iu',
);
const VERBATIM = new RegExp(`(${INLINE_CODE.source}|${LINK_START.source}[^\\s<>]*[^\\s<>*_~?!.,:;'"])`, 'iu');

/**
 * Escapes the characters that would let a one-line reason turn into markup: emphasis, links, HTML, tables, headings,
 * entities, and a leading list or quote marker. Inline code and bare URLs stay as they are; an empty comment ends a URL
 * before a backslash, which would become part of the link. A zero-width space after `@`, `#` and `GH-` keeps the reason
 * from mentioning people or linking issues.
 */
export function plainMarkdownLine(text: string): string {
  return text
    .split(VERBATIM)
    .map((part, i, parts) => {
      if (i % 2 === 1) return part;
      const escaped = part
        .replace(/[\\`*_[\]<>|~#&]/g, '\\$&')
        .replace(/@(?=\w)|#(?=\d)|\bGH-(?=\d)/gi, '$&\u200B')
        .replace(/(?:https?:\/\/|www\.)(?=\S*\\)/gi, '$&<!-- -->');
      return escaped.startsWith('\\') && i > 0 && !parts[i - 1]!.startsWith('`') ? `<!-- -->${escaped}` : escaped;
    })
    .join('')
    .replace(/^([-+=])/, '\\$1')
    .replace(/^(\d+)([.)])/, '$1\\$2');
}
