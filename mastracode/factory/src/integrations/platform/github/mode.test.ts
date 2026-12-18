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
  let queued: { count: number; resolve: () => void } | undefined;
  const storage: PlatformGithubModeStorage = {
    ...generic,
    settings: {
      ...generic.settings,
      get: async (orgId, userId) => {
        const value = await generic.settings.get(orgId, userId);
        if (hold > 0) {
          hold--;
          const released = new Promise<void>(resolve => held.push(resolve));
          if (queued && held.length >= queued.count) queued.resolve();
          await released;
        }
        return value;
      },
    },
  };
  return {
    storage,
    /** Holds the next `count` reads once they have read; resolves when all of them are held. */
    holdReads: (count: number) => {
      hold = count;
      return new Promise<void>(resolve => {
        queued = { count, resolve };
      });
    },
    release: async () => {
      queued = undefined;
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
    const held = holdReads(2);
    const stale = modes.get('org-1');
    const index = modes.orgsForInstallation(900);
    await held;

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
    const held = holdReads(1);
    const stale = modes.get('org-1');
    // The read has read storage before the other replica switches.
    await held;
    await other.saveConnect('org-1', connect);
    modes.invalidate('org-1');
    await release();

    expect((await stale).mode).toBe('legacy');
    expect((await modes.get('org-1')).mode).toBe('connect');
  });

  it('gives a connection two orgs claim at once to one of them, and never replaces it', async () => {
    const { storage, holdReads, release } = await heldStorage();
    const first = new PlatformGithubModes(() => storage);
    const second = new PlatformGithubModes(() => storage);
    // Both have read that no org owns it before either writes.
    const held = holdReads(2);
    const claims = Promise.all([first.claimConnection('org-1', 'conn-x'), second.claimConnection('org-2', 'conn-x')]);
    await held;
    await release();
    const [org1, org2] = await claims;

    expect([org1, org2].filter(Boolean)).toHaveLength(1);
    const owner = org1 ? 'org-1' : 'org-2';
    expect(await first.connectionOwners(['conn-x'])).toEqual(new Map([['conn-x', owner]]));
    // The winner's repeat claim still holds; the other's is still refused.
    await expect(first.claimConnection(owner, 'conn-x')).resolves.toBe(true);
    await expect(second.claimConnection(owner === 'org-1' ? 'org-2' : 'org-1', 'conn-x')).resolves.toBe(false);
  });
  it("takes an org off the installations its new record drops, and keeps others' claims", async () => {
    const { storage } = await heldStorage();
    const modes = new PlatformGithubModes(() => storage, { cacheTtlMs: 0 });
    await modes.saveConnect('org-1', connect);
    await modes.saveConnect('org-2', connect);

    // A refresh replaced 900 with 910 on org-1's record.
    await modes.saveConnect('org-1', {
      switchedAt: 1,
      installations: [{ accountLogin: 'acme', installationId: 910, connectionId: 'conn-github' }],
    });

    await expect(modes.orgsForInstallation(900)).resolves.toEqual(['org-2']);
    await expect(modes.orgsForInstallation(910)).resolves.toEqual(['org-1']);
  });

  it('reads the owners of many connections a few at a time', async () => {
    const { storage } = await heldStorage();
    let inFlight = 0;
    let most = 0;
    const counted: PlatformGithubModeStorage = {
      ...storage,
      settings: {
        ...storage.settings,
        get: async (orgId, userId) => {
          most = Math.max(most, ++inFlight);
          try {
            await new Promise(resolve => setTimeout(resolve, 1));
            return await storage.settings.get(orgId, userId);
          } finally {
            inFlight--;
          }
        },
      },
    };
    const modes = new PlatformGithubModes(() => counted);
    const ids = Array.from({ length: 101 }, (_, index) => `conn-${index}`);
    await modes.claimConnection('org-1', 'conn-3');
    await modes.claimConnection('org-2', 'conn-100');
    most = 0;

    const owners = await modes.connectionOwners(ids);

    expect(owners).toEqual(
      new Map([
        ['conn-3', 'org-1'],
        ['conn-100', 'org-2'],
      ]),
    );
    expect(most).toBeLessThanOrEqual(20);
  });
});
