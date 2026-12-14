import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import type { FactoryAuthUser } from './auth.js';
import { createSessionOwnerProfileResolver } from './routes/project-sessions.js';
import { createFactoryStorageForTests } from './storage/test-utils.js';
import { createUserDirectory, createUserProfileRecorder } from './user-profiles.js';

function appSignedInAs(user: FactoryAuthUser | undefined, recorder: ReturnType<typeof createUserProfileRecorder>) {
  const app = new Hono();
  app.use(async (c, next) => {
    if (user) c.set('factoryAuthUser' as never, user as never);
    await next();
  });
  app.use(recorder);
  app.get('/web/anything', c => c.text('ok'));
  return app;
}

describe('user profiles', () => {
  it('names session owners the auth provider cannot look up once they have signed in', async () => {
    const { userProfiles } = await createFactoryStorageForTests();
    // Platform auth without a credential that may list org members resolves nobody.
    const provider = {
      getUser: vi.fn(async () => null),
      getUsers: vi.fn(async (ids: string[]) => ids.map(() => null)),
    };
    const resolveOwners = createSessionOwnerProfileResolver(createUserDirectory(userProfiles, provider));
    const app = appSignedInAs(
      { id: 'user_joe', name: 'Joe Bloggs', email: 'joe@example.com', avatarUrl: 'https://img/joe.png' },
      createUserProfileRecorder(userProfiles),
    );

    expect((await app.request('/web/anything')).status).toBe(200);
    await vi.waitFor(async () => expect((await userProfiles.list(['user_joe'])).size).toBe(1));

    const owners = await resolveOwners(['user_joe', 'user_never_seen']);
    expect(owners.get('user_joe')).toEqual({ id: 'user_joe', name: 'Joe Bloggs', avatarUrl: 'https://img/joe.png' });
    expect(owners.has('user_never_seen')).toBe(false);
    expect(provider.getUsers).toHaveBeenCalledWith(['user_never_seen']);
  });

  it('records the WorkOS id sessions are owned by and falls back to the email for a name', async () => {
    const { userProfiles } = await createFactoryStorageForTests();
    const app = appSignedInAs(
      { id: 'local-id', workosId: 'user_workos', email: 'ana@example.com' },
      createUserProfileRecorder(userProfiles),
    );

    await app.request('/web/anything');

    await vi.waitFor(async () =>
      expect(await userProfiles.list(['user_workos'])).toEqual(
        new Map([['user_workos', { id: 'user_workos', name: 'ana@example.com' }]]),
      ),
    );
  });

  it('asks the auth provider for people it never saw sign in', async () => {
    const { userProfiles } = await createFactoryStorageForTests();
    await userProfiles.remember({ id: 'user_a', name: 'Remembered A' });
    const directory = createUserDirectory(userProfiles, {
      getUser: async id => (id === 'user_b' ? { id, name: 'Provider B' } : null),
    });

    expect(await directory.getUsers!(['user_b', 'user_a', 'user_c'])).toEqual([
      { id: 'user_b', name: 'Provider B' },
      { id: 'user_a', name: 'Remembered A' },
      null,
    ]);
    expect(await directory.getUser('user_a')).toEqual({ id: 'user_a', name: 'Remembered A' });
  });

  it('keeps remembered profiles when the batch lookup for the rest fails', async () => {
    const { userProfiles } = await createFactoryStorageForTests();
    await userProfiles.remember({ id: 'user_a', name: 'Remembered A' });
    const directory = createUserDirectory(userProfiles, {
      getUsers: async () => {
        throw new Error('member list refused');
      },
      getUser: async id => (id === 'user_b' ? { id, name: 'Provider B' } : null),
    });

    expect(await directory.getUsers!(['user_a', 'user_b'])).toEqual([
      { id: 'user_a', name: 'Remembered A' },
      { id: 'user_b', name: 'Provider B' },
    ]);
  });

  it('records nothing for requests without a signed-in user', async () => {
    const { userProfiles } = await createFactoryStorageForTests();
    const app = appSignedInAs(undefined, createUserProfileRecorder(userProfiles));

    expect((await app.request('/web/anything')).status).toBe(200);
    expect(await createUserDirectory(userProfiles, undefined).getUsers!(['user_a'])).toEqual([null]);
  });
});
