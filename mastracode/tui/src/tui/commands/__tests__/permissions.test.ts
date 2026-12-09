import { describe, expect, it, vi } from 'vitest';

import { handlePermissionsCommand } from '../permissions.js';
import type { SlashCommandContext } from '../types.js';

function makeCtx(revoked: boolean) {
  const revokeCategoryGrant = vi.fn(async () => revoked);
  const showInfo = vi.fn();
  const ctx = { showInfo, state: { session: { revokeCategoryGrant } } } as unknown as SlashCommandContext;
  return { ctx, revokeCategoryGrant, showInfo };
}

describe('/permissions revoke', () => {
  it('rejects an unknown category without calling the session', async () => {
    const { ctx, revokeCategoryGrant, showInfo } = makeCtx(true);
    await handlePermissionsCommand(ctx, ['revoke', 'exec']);
    expect(revokeCategoryGrant).not.toHaveBeenCalled();
    expect(showInfo).toHaveBeenCalledWith('Invalid category: exec. Must be one of: read, edit, execute, mcp');
  });

  it('revokes a known category and reports the result', async () => {
    const { ctx, revokeCategoryGrant, showInfo } = makeCtx(true);
    await handlePermissionsCommand(ctx, ['revoke', 'execute']);
    expect(revokeCategoryGrant).toHaveBeenCalledWith('execute');
    expect(showInfo).toHaveBeenCalledWith('Revoked "always allow" for execute on this thread.');
  });

  it('reports when the thread had no grant', async () => {
    const { ctx, showInfo } = makeCtx(false);
    await handlePermissionsCommand(ctx, ['revoke', 'mcp']);
    expect(showInfo).toHaveBeenCalledWith('No "always allow" grant for mcp on this thread.');
  });
});
