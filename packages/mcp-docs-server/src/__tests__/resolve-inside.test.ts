import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveInside } from '../utils';

describe('resolveInside', () => {
  const base = path.resolve('/srv/docs/migrations');

  it('resolves paths inside the base', () => {
    expect(resolveInside(base, 'upgrade-to-v1/agent.md')).toBe(path.join(base, 'upgrade-to-v1/agent.md'));
    expect(resolveInside(base, '')).toBe(base);
    expect(resolveInside(base, 'a/../b.md')).toBe(path.join(base, 'b.md'));
    expect(resolveInside(base, '..notes.md')).toBe(path.join(base, '..notes.md'));
  });

  it.each(['..', '../x.md', 'a/../../x.md', '../migrations-old/x.md', '/etc/hosts'])('rejects %s', segment => {
    expect(resolveInside(base, segment)).toBeUndefined();
  });
});
