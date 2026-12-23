import { describe, expect, it, vi } from 'vitest';

import { createFactoryStorageForTests, createSharedFactoryDatabaseForTests } from '../../test-utils.js';

describe('UserProfilesStorage', () => {
  it('keeps the latest profile per user', async () => {
    const { userProfiles } = await createFactoryStorageForTests();

    await userProfiles.remember({ id: 'user_a', name: 'Joe Bloggs', avatarUrl: 'https://img/a.png' });
    await userProfiles.remember({ id: 'user_a', name: 'Joe B.' });
    await userProfiles.remember({ id: 'user_b', name: '  Ana Lima  ' });

    const profiles = await userProfiles.list(['user_a', 'user_b', 'user_c']);
    expect([...profiles.values()].sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: 'user_a', name: 'Joe B.' },
      { id: 'user_b', name: 'Ana Lima' },
    ]);
  });

  it("corrects another replica's write once its own record of the row expires", async () => {
    const database = await createSharedFactoryDatabaseForTests();
    const { userProfiles: replicaA } = await database.connect('replica-a');
    const { userProfiles: replicaB } = await database.connect('replica-b');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await replicaA.remember({ id: 'user_a', name: 'Joe' });
      await replicaB.remember({ id: 'user_a', name: 'Joseph' });
      vi.advanceTimersByTime(5 * 60_000 + 1);

      await replicaA.remember({ id: 'user_a', name: 'Joe' });

      expect((await replicaA.list(['user_a'])).get('user_a')?.name).toBe('Joe');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores profiles without a name', async () => {
    const { userProfiles } = await createFactoryStorageForTests();

    await userProfiles.remember({ id: 'user_a', name: '   ' });

    expect(await userProfiles.list(['user_a'])).toEqual(new Map());
  });
});
