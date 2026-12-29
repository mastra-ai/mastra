import { describe, expect, it } from 'vitest';

import { colorPass, lineTokens } from './code-lines';

const passOf = (...lines: string[]) =>
  colorPass({ code: lines.join('\n'), tokens: lines.map(content => [{ content, className: `color-${content}` }]) });

const line = (text: string, index: number) => ({ text, index, tone: 'plain' as const });

describe('lineTokens', () => {
  it('keeps the colors of a line that moved, until the file is colored again', () => {
    expect(lineTokens(line('b', 2), passOf('a', 'b'))).toEqual([{ content: 'b', className: 'color-b' }]);
  });

  it('never shows other text than the line has', () => {
    expect(lineTokens(line('new', 0), passOf('old'))).toEqual([{ content: 'new' }]);
    expect(lineTokens(line('new', 0), undefined)).toEqual([{ content: 'new' }]);
  });
});
