import { describe, expect, it } from 'vitest';

import { createFactoryStorageForTests } from '../../test-utils.js';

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

  it('ignores profiles without a name', async () => {
    const { userProfiles } = await createFactoryStorageForTests();

    await userProfiles.remember({ id: 'user_a', name: '   ' });

    expect(await userProfiles.list(['user_a'])).toEqual(new Map());
  });
});
