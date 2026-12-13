import { describe, expect, it } from 'vitest';

import { splitIncompleteTail } from './terminal-backend-binary.js';

describe('splitIncompleteTail', () => {
  it.each([
    ['plain text', 'hello'],
    ['a finished CSI sequence', 'hello\x1b[3J'],
    ['a finished private-mode CSI sequence', 'a\x1b[?2031h'],
    ['a finished OSC sequence ended by BEL', 'a\x1b]52;c;aGk=\x07'],
    ['a finished OSC sequence ended by ST', 'a\x1b]11;?\x1b\\'],
    ['a finished two-character escape', 'a\x1b7'],
  ])('passes through %s', (_label, data) => {
    expect(splitIncompleteTail(data)).toEqual([data, '']);
  });

  it.each([
    ['a lone escape', 'hello\x1b', 'hello', '\x1b'],
    ['a CSI sequence with no final byte', 'hello\x1b[?20', 'hello', '\x1b[?20'],
    ['a bare CSI introducer', 'hello\x1b[', 'hello', '\x1b['],
    ['an OSC sequence with no terminator', 'a\x1b]52;c;aGk', 'a', '\x1b]52;c;aGk'],
    ['a DCS sequence with no terminator', 'a\x1bP1$r', 'a', '\x1bP1$r'],
  ])('holds back %s', (_label, data, complete, tail) => {
    expect(splitIncompleteTail(data)).toEqual([complete, tail]);
  });

  it('holds back only the escape when an ST terminator is cut in half', () => {
    expect(splitIncompleteTail('a\x1b]11;?\x1b')).toEqual(['a\x1b]11;?', '\x1b']);
  });

  it('holds back a frame until the app finishes drawing it', () => {
    const [first, tail] = splitIncompleteTail('a\x1b[?2026h\x1b[2K  \u2192 Experimental ag');
    expect(first).toBe('a');
    expect(splitIncompleteTail(`${tail}ent\x1b[?2026l`)).toEqual([
      '\x1b[?2026h\x1b[2K  \u2192 Experimental agent\x1b[?2026l',
      '',
    ]);
  });

  it('passes finished frames through and holds back only the unfinished one', () => {
    const finished = '\x1b[?2026hone\x1b[?2026l';
    expect(splitIncompleteTail(`${finished}\x1b[?2026htwo`)).toEqual([finished, '\x1b[?2026htwo']);
  });

  it('yields the whole sequence once the rest of a split read arrives', () => {
    const [first, tail] = splitIncompleteTail('a\x1b[?10');
    expect(first).toBe('a');
    expect(splitIncompleteTail(`${tail}04hb`)).toEqual(['\x1b[?1004hb', '']);
  });
});
