import { describe, expect, it } from 'vitest';

import { POSTGRES_IDENTIFIER_MAX_LENGTH, normalizeDefaultIndexNames, truncateIdentifier } from './constraint-utils';

const LIMIT = POSTGRES_IDENTIFIER_MAX_LENGTH;

describe('truncateIdentifier', () => {
  it('leaves a value of exactly the byte limit untouched', () => {
    const exact = 'a'.repeat(LIMIT);
    expect(truncateIdentifier(exact)).toBe(exact);
    expect(Buffer.byteLength(truncateIdentifier(exact), 'utf-8')).toBe(LIMIT);
  });

  it('truncates an ASCII value one byte over the limit', () => {
    const over = 'a'.repeat(LIMIT + 1);
    expect(truncateIdentifier(over)).toBe('a'.repeat(LIMIT));
  });

  it('counts bytes rather than characters', () => {
    // '€' is 3 bytes in UTF-8: 21 of them are exactly the limit, 22 are over.
    expect(truncateIdentifier('€'.repeat(21))).toBe('€'.repeat(21));
    const result = truncateIdentifier('€'.repeat(22));
    expect(result).toBe('€'.repeat(21));
    expect(Buffer.byteLength(result, 'utf-8')).toBeLessThanOrEqual(LIMIT);
  });

  it('never splits a multibyte character or a surrogate pair', () => {
    expect(truncateIdentifier('😀hello', 3)).toBe('');
    expect(truncateIdentifier('😀hello', 4)).toBe('😀');
  });
});

describe('normalizeDefaultIndexNames', () => {
  it('returns names that fit unchanged, including their case', () => {
    const definitions = [{ name: 'Short_Mixed_Case_idx' }, { name: 'a'.repeat(LIMIT) }];
    expect(normalizeDefaultIndexNames(definitions)).toEqual(definitions);
  });

  it('shortens an over-limit name to exactly the limit, ending in 8 hex characters', () => {
    const name = `${'tenant_schema'.repeat(8)}_mastra_threads_resourceid_createdat_idx`;
    const [normalized] = normalizeDefaultIndexNames([{ name }]);

    expect(Buffer.byteLength(normalized!.name, 'utf-8')).toBe(LIMIT);
    expect(normalized!.name).toMatch(/_[0-9a-f]{8}$/);
    expect(normalized!.name).toBe(normalized!.name.toLowerCase());
  });

  it('is deterministic, so repeated init calls agree on the same name', () => {
    const name = `${'x'.repeat(40)}_mastra_ai_spans_entitytype_entityname_idx`;
    expect(normalizeDefaultIndexNames([{ name }])).toEqual(normalizeDefaultIndexNames([{ name }]));
  });

  it('keeps names that share a long prefix distinct instead of colliding on truncation', () => {
    const prefix = 'y'.repeat(40);
    const names = ['mastra_ai_spans_entitytype_entityid_idx', 'mastra_ai_spans_entitytype_entityname_idx'].map(
      suffix => `${prefix}_${suffix}`,
    );
    const normalized = normalizeDefaultIndexNames(names.map(name => ({ name }))).map(definition => definition.name);

    expect(new Set(normalized).size).toBe(2);
    for (const name of normalized) expect(Buffer.byteLength(name, 'utf-8')).toBeLessThanOrEqual(LIMIT);
  });

  it('preserves the other fields of the definitions it shortens', () => {
    const [normalized] = normalizeDefaultIndexNames([
      { name: `${'z'.repeat(40)}_mastra_scores_trace_id_span_id_created_at_idx`, table: 'mastra_scorers' },
    ]);

    expect(normalized).toMatchObject({ table: 'mastra_scorers' });
    expect(normalized!.name).not.toContain('created_at_idx');
  });
});
