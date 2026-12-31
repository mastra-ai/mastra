import { describe, expect, it } from 'vitest';

import { colorPass, editLines, fileLines, lineTokens } from './code-lines';

const passOf = (...lines: string[]) =>
  colorPass({ code: lines.join('\n'), tokens: lines.map(content => [{ content, className: `color-${content}` }]) });

const line = (text: string, index: number) => ({ text, index, tone: 'plain' as const });

describe('lineTokens', () => {
  it('keeps the colors of a line that moved, until the file is colored again', () => {
    expect(lineTokens(line('b', 2), [passOf('a', 'b')])).toEqual([{ content: 'b', className: 'color-b' }]);
  });

  it('keeps what is colored of the line being typed and shows the rest at once', () => {
    expect(lineTokens({ ...line('const a', 0), tone: 'typed' }, [passOf('const')])).toEqual([
      { content: 'const', className: 'color-const' },
      { content: ' a' },
    ]);
  });

  it('never shows other text than the line has', () => {
    expect(lineTokens(line('new', 0), [passOf('old'), undefined])).toEqual([{ content: 'new' }]);
  });
});

describe('numbering', () => {
  it('numbers removed lines and the code after them as the file still does, and typed lines not at all', () => {
    const lines = ['a', 'b', 'c'];
    const edit = { kind: 'replace' as const, start: 1, end: 2, typed: ['B', 'BB'], typing: true };
    const { removed, typed } = editLines(lines, edit);

    expect(removed.map(row => row.number)).toEqual([2]);
    expect(typed.map(row => row.number)).toEqual([undefined, undefined]);
    expect(fileLines(lines, edit.end, lines.length, new Set()).map(row => row.number)).toEqual([3]);
  });
});
