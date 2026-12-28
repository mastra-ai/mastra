import { describe, expect, it } from 'vitest';
import { mergeRiskSchema, plainMarkdownLine } from './review-merge-risk.js';

describe('mergeRiskSchema', () => {
  it.each([
    ['level 0', { level: 0, reason: 'Docs only.' }],
    ['level 6', { level: 6, reason: 'Docs only.' }],
    ['a fractional level', { level: 4.5, reason: 'Docs only.' }],
    ['a level given as text', { level: '4', reason: 'Docs only.' }],
    ['a reason over two lines', { level: 4, reason: 'Local change.\nWell tested.' }],
    ['a reason with a carriage return', { level: 4, reason: 'Local change.\r\nWell tested.' }],
    ['an empty reason', { level: 4, reason: '   ' }],
    ['a reason over 280 characters', { level: 4, reason: 'x'.repeat(281) }],
    ['no reason', { level: 4 }],
  ])('rejects %s', (_, value) => {
    expect(mergeRiskSchema.safeParse(value).success).toBe(false);
  });

  it('accepts every level from 1 to 5 and trims the reason', () => {
    for (const level of [1, 2, 3, 4, 5]) {
      expect(mergeRiskSchema.parse({ level, reason: '  Touches billing.  ' })).toEqual({
        level,
        reason: 'Touches billing.',
      });
    }
  });
});

describe('plainMarkdownLine', () => {
  it('escapes inline markup', () => {
    expect(plainMarkdownLine('<img src=x> changes `core` *and* [docs](https://x.test) | #1 & more')).toBe(
      '\\<img src=x\\> changes \\`core\\` \\*and\\* \\[docs\\](https://x.test) \\| \\#1 \\& more',
    );
  });

  it.each([
    ['- a list item', '\\- a list item'],
    ['+ a list item', '\\+ a list item'],
    ['1. a numbered item', '1\\. a numbered item'],
    ['2) a numbered item', '2\\) a numbered item'],
    ['> a quote', '\\> a quote'],
    ['--- a rule', '\\--- a rule'],
    ['A plain sentence.', 'A plain sentence.'],
  ])('neutralises a leading block marker: %s', (input, expected) => {
    expect(plainMarkdownLine(input)).toBe(expected);
  });
});
