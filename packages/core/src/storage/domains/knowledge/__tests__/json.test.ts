import { describe, expect, it } from 'vitest';
import { parseKnowledgeSequenceTime } from '../json';

describe('parseKnowledgeSequenceTime', () => {
  it('checks the calendar in the literal year, so a leap day in year 0000 reads and one in 1900 does not', () => {
    expect(parseKnowledgeSequenceTime('0000-02-29T00:00:00Z')?.toISOString()).toBe('0000-02-29T00:00:00.000Z');
    expect(parseKnowledgeSequenceTime('0099-12-31T23:59Z')?.toISOString()).toBe('0099-12-31T23:59:00.000Z');
    expect(parseKnowledgeSequenceTime('1900-02-29T00:00:00Z')).toBeUndefined();
    expect(parseKnowledgeSequenceTime('2026-02-30T00:00Z')).toBeUndefined();
  });
});
