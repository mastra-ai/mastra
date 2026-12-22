import { describe, expect, it } from 'vitest';
import { wrappedLineCount } from './circleText';

describe('wrappedLineCount', () => {
  it('counts the lines a name wraps to with words kept whole', () => {
    expect(wrappedLineCount('aaaaa bbbbb ccccc', 10)).toBe(3);
    expect(wrappedLineCount('aaaa bbbb', 10)).toBe(1);
    expect(wrappedLineCount('FAQ', 10)).toBe(1);
    expect(wrappedLineCount('', 10)).toBe(0);
  });

  it('breaks after a colon too, with no space, as the circle does', () => {
    expect(wrappedLineCount('aaaaa:bbbbb:ccccc:ddddd:eeeee:fffff', 10)).toBe(6);
    expect(wrappedLineCount('role:acme:admin', 10)).toBe(2);
  });
});
