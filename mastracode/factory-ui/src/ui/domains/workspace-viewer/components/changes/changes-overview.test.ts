import { describe, expect, it } from 'vitest';

import type { WorkspaceChange } from '@internal/factory-contract';
import { additionShare, conflictCount, overviewOrder, splitPath } from '@mastra/playground-ui/domains/factory';

const change = (path: string, rest: Partial<WorkspaceChange> = {}): WorkspaceChange => ({
  path,
  status: 'modified',
  ...rest,
});

describe('the workspace overview of a branch’s changes', () => {
  it('lists conflicted files first, keeping the rest in their order', () => {
    const changes = [change('a.ts'), change('b.ts', { status: 'conflicted' }), change('c.ts')];

    expect(overviewOrder(changes).map(item => item.path)).toEqual(['b.ts', 'a.ts', 'c.ts']);
    expect(conflictCount(changes)).toBe(1);
  });

  it('splits a path into the file name and the folder it sits in', () => {
    expect(splitPath('packages/core/src/retry.ts')).toEqual({ name: 'retry.ts', directory: 'packages/core/src' });
    expect(splitPath('CHANGELOG.md')).toEqual({ name: 'CHANGELOG.md', directory: '' });
  });

  it('has no ratio for a file without line counts', () => {
    expect(additionShare(change('a.ts', { additions: 3, deletions: 1 }))).toBe(0.75);
    expect(additionShare(change('a.png', { binary: true }))).toBeUndefined();
  });
});
