import { describe, expect, it } from 'vitest';

import { createFactoryStorageForTests } from '../../test-utils.js';

describe('UserPreferencesStorage', () => {
  it('defaults notifications to off', async () => {
    const seed = await createFactoryStorageForTests();

    expect(await seed.preferences.get({ orgId: 'org-1', userId: 'user-1' })).toEqual({ notifications: 'off' });
  });

  it('keeps one row per user', async () => {
    const seed = await createFactoryStorageForTests();

    await seed.preferences.set({ orgId: 'org-1', userId: 'user-1', notifications: 'bell' });
    await seed.preferences.set({ orgId: 'org-1', userId: 'user-1', notifications: 'both' });

    expect(await seed.preferences.get({ orgId: 'org-1', userId: 'user-1' })).toEqual({ notifications: 'both' });
    expect(await seed.preferences.get({ orgId: 'org-1', userId: 'user-2' })).toEqual({ notifications: 'off' });
  });
});
