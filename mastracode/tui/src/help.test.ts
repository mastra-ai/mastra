import { describe, expect, it } from 'vitest';
import { renderRows } from './help.js';

describe('renderRows', () => {
  it('puts each label on its own line, with aligned help below, when no label fits the help column', () => {
    // Both labels are longer than the 40 characters a label may take before it wraps.
    const rows = [
      { label: `alpha ${'<argument> '.repeat(4).trim()}`, help: 'First command' },
      { label: `beta ${'[--option <value>] '.repeat(3).trim()}`, help: 'Second command' },
    ];

    const lines = renderRows(rows).split('\n');

    expect(lines).toEqual([
      `  ${rows[0]!.label}`,
      expect.stringMatching(/^ +First command$/),
      `  ${rows[1]!.label}`,
      expect.stringMatching(/^ +Second command$/),
    ]);
    expect(lines[1]!.indexOf('First command')).toBe(lines[3]!.indexOf('Second command'));
  });
});
