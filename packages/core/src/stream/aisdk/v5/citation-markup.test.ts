import { describe, expect, it } from 'vitest';
import { CitationStreamSanitizer } from './citation-markup';

const cite = '\uE200cite\uE202turn0search0\uE201';
const escaped = String.raw`\ue200cite\uE202turn0search0\ue201`;

function sanitize(deltas: string[], json = false) {
  const stream = new CitationStreamSanitizer(json);
  return deltas.map(delta => stream.push(delta)).join('') + stream.flush();
}

const args = `{"label":"one","label${escaped}":"two${cite}","nested":[{"text":"${escaped}ok"},{"text":"${String.raw`\\ue200cite\\ue202turn0search0\\ue201 \"quoted\"`}"}]}`;
const cleaned = {
  label: 'one',
  [`label${cite}`]: 'two',
  nested: [{ text: 'ok' }, { text: String.raw`\ue200cite\ue202turn0search0\ue201` + ' "quoted"' }],
};

it('preserves distinct JSON keys and cleans only values at every split (#29316)', () => {
  for (let i = 0; i <= args.length; i++) {
    expect(JSON.parse(sanitize([args.slice(0, i), args.slice(i)], true)), `split at ${i}`).toEqual(cleaned);
  }
  expect(JSON.parse(sanitize(args.split(''), true))).toEqual(cleaned);
});

it('streams clean text immediately while tracking independent split markers', () => {
  const first = new CitationStreamSanitizer();
  const second = new CitationStreamSanitizer();
  expect(first.push(`first ${cite.slice(0, 4)}`)).toBe('first ');
  expect(second.push('second')).toBe('second');
  expect(first.push(`${cite.slice(4)} done`)).toBe(' done');
  expect(first.flush()).toBe('');
});

describe('incomplete and long markers', () => {
  it.each(['icon \uE200 and \uE201', 'before \uE200cite', '\uE200cite\uE201', '\uE200cite\uE202\uE201'])(
    'preserves %j',
    text => expect(sanitize(text.split(''))).toBe(text),
  );

  it('passes malformed and incomplete JSON escapes through unchanged', () => {
    for (const input of [String.raw`{"key":"\uE200cite\uE20`, String.raw`{"key":"\uE200cite\uE2"}`]) {
      expect(sanitize(input.split(''), true)).toBe(input);
    }
  });

  it('removes a long multi-source marker without dropping adjacent text', () => {
    const long = `\uE200filecite${'\uE202turn0file0'.repeat(1000)}\uE201`;
    expect(sanitize(`a${long}b`.split(''))).toBe('ab');
  });
});
