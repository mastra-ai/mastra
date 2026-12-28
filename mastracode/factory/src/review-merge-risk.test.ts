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
    expect(plainMarkdownLine('<img src=x> changes *core* and [docs](x) | one & more `open')).toBe(
      '\\<img src=x\\> changes \\*core\\* and \\[docs\\](x) \\| one \\& more \\`open',
    );
  });

  it('keeps inline code and bare URLs as written', () => {
    const url = 'https://github.com/o/r/blob/main/src/my_file.ts#L10';
    expect(plainMarkdownLine(`Marks \`create_tool\` \`@deprecated\`, as in ${url}`)).toBe(
      `Marks \`create_tool\` \`@deprecated\`, as in ${url}`,
    );
  });

  it.each([
    ['See <https://a.test/pull/1> first', 'See \\<https://a.test/pull/1<!-- -->\\> first'],
    ['Parses https://a.test/<owner>', 'Parses https://a.test/<!-- -->\\<owner\\>'],
    ['Allows https://a.test/*, then *all*', 'Allows https://a.test/<!-- -->\\*, then \\*all\\*'],
    ['Allows https://*.a.test', 'Allows https://<!-- -->\\*.a.test'],
    ['Reads (https://a.test/x_y).', 'Reads (https://a.test/x_y).'],
    ['Reads https://a_b.a.test/x_y', 'Reads https://a_b.a.test/x_y'],
    ['Uses www.a.test/x_y', 'Uses www.a.test/x_y'],
    ['Uses www._bold_\\ now', 'Uses www.<!-- -->\\_bold\\_\\\\ now'],
    ['Uses www._@octocat_\\ now', 'Uses www.<!-- -->\\_@\u200Boctocat\\_\\\\ now'],
    ['Uses https://my_host/_@octocat_', 'Uses https://<!-- -->my\\_host/\\_@\u200Boctocat\\_'],
  ])('ends a URL before the text after it: %s', (reason, expected) => {
    expect(plainMarkdownLine(reason)).toBe(expected);
  });

  it('mentions nobody and links no issue', () => {
    expect(plainMarkdownLine('Asked by @octocat and @org/team in #123, o/r#7 and GH-9')).toBe(
      'Asked by @\u200Boctocat and @\u200Borg/team in \\#\u200B123, o/r\\#\u200B7 and GH-\u200B9',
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
