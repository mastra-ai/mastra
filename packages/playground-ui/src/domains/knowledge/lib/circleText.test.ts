import { describe, expect, it } from 'vitest';
import { fitWords, wrappedLineCount } from './circleText';

describe('fitWords', () => {
  it('cuts a word wider than the line with an ellipsis, and leaves the words that fit whole', () => {
    expect(fitWords('Customer-facing escalation', 4.5)).toBe('Custom\u2026 escalati\u2026');
    expect(fitWords('books', 5)).toBe('books');
    expect(fitWords('site:mastra', 4)).toBe('site:mastra');
    expect(fitWords('Get a custom demo', 5)).toBe('Get a custom demo');
  });

  it('keeps a word that only just fits, and cuts a wider word with as many letters', () => {
    // A 76px circle gives its 12px name 56.2px. Measured in the UI font, Customer is 54.6px and Commerce 62.2px.
    const line = (76 * 0.74) / 12;
    expect(fitWords('Customer', line)).toBe('Customer');
    expect(fitWords('Commerce', line)).toBe('Comme\u2026');
  });

  it('fits words joined by a non-breaking space as one, since the circle cannot wrap there', () => {
    expect(fitWords('WWWW\u00a0WWWW', 5)).toBe('WWWW\u2026');
    expect(wrappedLineCount('aaa\u00a0aaa', 6)).toBe(1);
  });

  it('keeps the colon of a part it cuts, so the name can still wrap there', () => {
    expect(fitWords('WWWWWWWW:WWWWWWWW', 6)).toBe('WWWWW\u2026:WWWWW\u2026');
  });

  it('gives letters outside the Latin alphabet their full width', () => {
    expect(fitWords('\u65e5\u672c\u8a9e\u30ac\u30a4\u30c9', 5)).toBe('\u65e5\u672c\u8a9e\u30ac\u2026');
    expect(fitWords('\u041f\u043e\u043b\u0438\u0442\u0438\u043a\u0430', 6)).toBe(
      '\u041f\u043e\u043b\u0438\u0442\u0438\u043a\u0430',
    );
  });
});

describe('wrappedLineCount', () => {
  it('counts the lines a name wraps to with words kept whole', () => {
    expect(wrappedLineCount('aaaaa bbbbb ccccc', 6)).toBe(3);
    expect(wrappedLineCount('aaaa bbbb', 6)).toBe(1);
    expect(wrappedLineCount('FAQ', 6)).toBe(1);
    expect(wrappedLineCount('', 6)).toBe(0);
  });

  it('breaks after a colon too, with no space, as the circle does', () => {
    expect(wrappedLineCount('aaaaa:bbbbb:ccccc:ddddd:eeeee:ggggg', 5.5)).toBe(6);
    expect(wrappedLineCount('role:acme:admin', 6)).toBe(2);
  });
});
