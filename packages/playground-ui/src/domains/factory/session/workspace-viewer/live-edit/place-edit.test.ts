import { describe, expect, it } from 'vitest';

import { contentLines } from '../file/content-lines';
import { placeEdit } from './place-edit';

const file = `function run() {
  const a = 1;
  const b = 2;
  return a + b;
}
`;

const replace = (oldText: string, newText: string) => ({ kind: 'replace' as const, oldText, newText });

describe('placeEdit', () => {
  it('draws the text being typed right under the lines it replaces', () => {
    expect(placeEdit(file, replace('  const b = 2;\n  return a + b;', '  const b = 3;\n  ret'), true)).toEqual({
      kind: 'replace',
      start: 2,
      end: 4,
      typed: ['  const b = 3;', '  ret'],
      typing: true,
    });
  });

  it('leaves alone the lines an edit repeats around its change', () => {
    const edit = replace(
      '  const a = 1;\n  const b = 2;\n  return a + b;',
      '  const a = 1;\n  const b = 3;\n  return a + b;',
    );

    expect(placeEdit(file, edit, false)).toMatchObject({ start: 2, end: 3, typed: ['  const b = 3;'] });
  });

  it('draws whole lines for an edit inside one', () => {
    expect(placeEdit(file, replace('a + b', 'a * b'), false)).toMatchObject({
      start: 3,
      end: 4,
      typed: ['  return a * b;'],
    });
  });

  it('draws nothing typed for an edit that only removes lines', () => {
    expect(placeEdit(file, replace('  const b = 2;\n', ''), false)).toMatchObject({ start: 2, end: 3, typed: [] });
  });

  it.each([
    ['joins the next line on when the new text drops the line break', 'a\nb\nc\n', 'b\n', 'B'],
    ['keeps the line an edit empties', 'a\nb\nc\n', 'b', ''],
    ['keeps the first line an edit empties', 'a\nb', 'a', ''],
    ['removes a line with its line break', 'a\nb\nc\n', 'b\n', ''],
    ['adds a line after the last one', 'a\nb\n', 'b\n', 'b\nc\n'],
    ['opens no line after a last line break it adds', 'a', 'a', 'b\n'],
    ['drops the last line break', 'a\nb\n', 'b\n', 'B'],
  ])('shows the file as the edit leaves it: %s', (_case, content, oldText, newText) => {
    const placed = placeEdit(content, replace(oldText, newText), false);

    const lines = contentLines(content);
    const shown = placed && lines.toSpliced(placed.start, placed.end - placed.start, ...placed.typed);
    expect(shown).toEqual(contentLines(content.replace(oldText, newText)));
  });

  it('stops drawing an edit the file already holds, one that repeats its old text included', () => {
    const done = file.replace('  const b = 2;', '  const b = 2;\n  const c = 3;');

    expect(placeEdit(done, replace('  const b = 2;', '  const b = 2;\n  const c = 3;'), false)).toBeUndefined();
    expect(placeEdit(done, replace('  const z = 9;', '  const b = 2;'), false)).toBeUndefined();
  });

  it('writes a new file from its first line, without a line after its last break', () => {
    expect(placeEdit('', { kind: 'write', content: 'one\ntwo\n' }, false)?.typed).toEqual(['one', 'two']);
    expect(placeEdit('', { kind: 'write', content: 'one\n' }, true)?.typed).toEqual(['one', '']);
  });
});
