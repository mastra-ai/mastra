import { describe, expect, it } from 'vitest';

import { createPlatformStorageForTests } from '../test-utils.js';
import { PlatformGithubModes } from './mode.js';
import type { PlatformGithubModeStorage } from './mode.js';

/** Real storage, with each settings read held until the test lets it finish. */
async function heldStorage() {
  const seed = await createPlatformStorageForTests();
  const generic = seed.integrations.forIntegration('github') as unknown as PlatformGithubModeStorage;
  const held: Array<() => void> = [];
  let hold = 0;
  const storage: PlatformGithubModeStorage = {
    ...generic,
    settings: {
      ...generic.settings,
      get: async (orgId, userId) => {
        const value = await generic.settings.get(orgId, userId);
        if (hold > 0) {
          hold--;
          await new Promise<void>(resolve => held.push(resolve));
        }
        return value;
      },
    },
  };
  return {
    storage,
    /** Holds the next `count` reads once they have read. */
    holdReads: (count: number) => {
      hold = count;
    },
    release: async () => {
      for (const resolve of held.splice(0)) resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
    },
  };
}

const connect = { switchedAt: 1, installations: [{ accountLogin: 'acme', installationId: 900, connectionId: 'conn-github' }] };

describe('PlatformGithubModes', () => {
  it("never caches what a read saw before this replica's own save", async () => {
    const { storage, holdReads, release } = await heldStorage();
    const modes = new PlatformGithubModes(() => storage);
    holdReads(2);
    const stale = modes.get('org-1');
    const index = modes.orgsForInstallation(900);
    await new Promise(resolve => setTimeout(resolve, 10));

    // The switch commits while those reads are still in flight.
    await modes.saveConnect('org-1', connect);
    await release();
    expect((await stale).mode).toBe('legacy');
    expect(await index).toEqual([]);

    expect((await modes.get('org-1')).mode).toBe('connect');
    await expect(modes.orgsForInstallation(900)).resolves.toEqual(['org-1']);
  });

  it("never caches what a read saw before another replica's switch was invalidated", async () => {
    const { storage, holdReads, release } = await heldStorage();
    const modes = new PlatformGithubModes(() => storage);
    const other = new PlatformGithubModes(() => storage);
    holdReads(1);
    const stale = modes.get('org-1');
    // Let the read reach storage before the other replica switches.
    await new Promise(resolve => setTimeout(resolve, 10));
    await other.saveConnect('org-1', connect);
    modes.invalidate('org-1');
    await release();

    expect((await stale).mode).toBe('legacy');
    expect((await modes.get('org-1')).mode).toBe('connect');
  });
});
