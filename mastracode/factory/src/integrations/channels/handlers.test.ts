import { describe, expect, it } from 'vitest';

import { ignoredMessageCheck } from './handlers.js';

describe('ignoredMessageCheck', () => {
  it('skips messages that start with `aside` by default, in any case', () => {
    const ignored = ignoredMessageCheck();
    expect(ignored('aside: lunch?')).toBe(true);
    expect(ignored('ASIDE lunch?')).toBe(true);
    expect(ignored('aside')).toBe(true);
    expect(ignored('asides can wait')).toBe(false);
    expect(ignored('as an aside, lunch?')).toBe(false);
  });

  it('replaces the default with the given words, and skips nothing with an empty list', () => {
    const ignored = ignoredMessageCheck(['btw']);
    expect(ignored('btw, lunch?')).toBe(true);
    expect(ignored('aside: lunch?')).toBe(false);
    expect(ignoredMessageCheck([])('aside: lunch?')).toBe(false);
  });

  it('matches phrases and trims the entries', () => {
    const ignored = ignoredMessageCheck(['  off topic ']);
    expect(ignored('Off Topic: who is up for lunch?')).toBe(true);
    expect(ignored('off topics')).toBe(false);
    expect(ignored('off')).toBe(false);
  });

  it('matches an accented word whichever Unicode form the entry and the message use', () => {
    const composed = 'caf\u00e9';
    const decomposed = 'cafe\u0301';
    for (const [prefix, text] of [
      [composed, `${decomposed}? anyone`],
      [decomposed, `${composed}? anyone`],
    ]) {
      const ignored = ignoredMessageCheck([prefix!]);
      expect(ignored(text!)).toBe(true);
      expect(ignored(`${text!.slice(0, -'? anyone'.length)}s anyone`)).toBe(false);
    }
    // Without the accent it is another word.
    expect(ignoredMessageCheck(['cafe'])(`${composed} anyone`)).toBe(false);
  });

  it('treats letters, marks and digits of any script as part of the word', () => {
    expect(ignoredMessageCheck(['кстати'])('Кстати, обед?')).toBe(true);
    expect(ignoredMessageCheck(['кстати'])('кстатиный')).toBe(false);
    // The virama after स continues the word नमस्ते.
    expect(ignoredMessageCheck(['नमस'])('नमस्ते')).toBe(false);
    expect(ignoredMessageCheck(['note'])('note2self')).toBe(false);
    expect(ignoredMessageCheck(['note'])('note_to_self')).toBe(false);
  });

  it('reads entries as literal text, not regular expressions', () => {
    const ignored = ignoredMessageCheck(['c++', 'a.b', '(fyi)']);
    expect(ignored('c++ question')).toBe(true);
    expect(ignored('a.b test')).toBe(true);
    expect(ignored('axb test')).toBe(false);
    expect(ignored('(fyi) lunch')).toBe(true);
    expect(ignored('fyi lunch')).toBe(false);
  });

  it('rejects an empty entry, which would skip every message', () => {
    expect(() => ignoredMessageCheck(['aside', ''])).toThrow("'ignorePrefixes' can't hold an empty entry");
    expect(() => ignoredMessageCheck(['  '])).toThrow("'ignorePrefixes' can't hold an empty entry");
  });
});
