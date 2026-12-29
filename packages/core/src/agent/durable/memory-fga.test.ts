import { describe, expect, it, vi } from 'vitest';

import { MastraFGAPermissions } from '../../auth/ee';
import { RequestContext } from '../../request-context';
import { authorizeDurableMemory } from './memory-fga';

const permission = MastraFGAPermissions.MEMORY_WRITE;

function provider(allowed: string[]) {
  const require = vi.fn(async (user: { id: string }) => {
    if (!allowed.includes(user.id)) throw new Error(`denied ${user.id}`);
  });
  return { require, fgaProvider: { require } as any };
}

describe('authorizeDurableMemory', () => {
  it('reuses a check for the same caller', async () => {
    const { require, fgaProvider } = provider(['u1']);
    const checks = new Map<string, Promise<void>>();
    const options = { threadId: 'thread-1', permission, fgaProvider };
    await authorizeDurableMemory(checks, { ...options, user: { id: 'u1' } });
    await authorizeDurableMemory(checks, { ...options, user: { id: 'u1' } });
    expect(require).toHaveBeenCalledTimes(1);
  });

  it("does not let one caller's grant cover a later segment's different caller", async () => {
    const { fgaProvider } = provider(['u1']);
    const checks = new Map<string, Promise<void>>();
    const options = { threadId: 'thread-1', permission, fgaProvider };
    await authorizeDurableMemory(checks, { ...options, user: { id: 'u1' } });

    await expect(authorizeDurableMemory(checks, { ...options, user: { id: 'u2' } })).rejects.toThrow('denied u2');
  });

  it('checks again for a different thread or tenant', async () => {
    const { require, fgaProvider } = provider(['u1']);
    const checks = new Map<string, Promise<void>>();
    const options = { threadId: 'thread-1', permission, fgaProvider, user: { id: 'u1' } };
    await authorizeDurableMemory(checks, options);
    await authorizeDurableMemory(checks, { ...options, threadId: 'thread-2' });
    await authorizeDurableMemory(checks, {
      ...options,
      requestContext: new RequestContext([['organizationId', 'org-2']]),
    });
    expect(require).toHaveBeenCalledTimes(3);
  });
});
