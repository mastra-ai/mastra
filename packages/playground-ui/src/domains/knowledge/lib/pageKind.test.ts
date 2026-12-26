import { describe, expect, it } from 'vitest';

import type { KnowledgePagePayload } from '../pageTypes';
import { pageKindLabel, sequenceItemCountLabel } from './pageKind';

const page = (extra: Partial<KnowledgePagePayload> = {}) =>
  ({ id: 'p', name: 'P', scopeId: 's', parentId: null, ...extra }) as KnowledgePagePayload;

describe('pageKindLabel', () => {
  it('names a page, a scope and its display label', () => {
    expect(pageKindLabel(page())).toBe('Page');
    expect(pageKindLabel(page({ isScope: true }))).toBe('Scope');
    expect(pageKindLabel(page({ isScope: true, displayLabel: 'Team' }))).toBe('Team');
  });

  it('names a sequence by how it orders its items', () => {
    expect(pageKindLabel(page({ sequence: { orderBy: 'timeline', itemCount: 21 } }))).toBe('Timeline');
    expect(pageKindLabel(page({ sequence: { orderBy: 'position' } }))).toBe('Ordered');
  });

  it('names a function', () => {
    expect(pageKindLabel(page({ function: { definition: 'shell/run' } }))).toBe('Function');
  });

  it('keeps a scope a scope even when it reports sequence info', () => {
    expect(pageKindLabel(page({ isScope: true, sequence: { orderBy: 'timeline' } }))).toBe('Scope');
  });
});

describe('sequenceItemCountLabel', () => {
  it('counts items, empty included, and nothing for a page without a count', () => {
    expect(sequenceItemCountLabel(page({ sequence: { orderBy: 'timeline', itemCount: 21 } }))).toBe('21 items');
    expect(sequenceItemCountLabel(page({ sequence: { orderBy: 'position', itemCount: 1 } }))).toBe('1 item');
    expect(sequenceItemCountLabel(page({ sequence: { orderBy: 'position', itemCount: 0 } }))).toBe('0 items');
    expect(sequenceItemCountLabel(page({ sequence: { orderBy: 'position' } }))).toBeNull();
    expect(sequenceItemCountLabel(page())).toBeNull();
  });
});
