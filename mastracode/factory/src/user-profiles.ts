import type { IUserProvider } from '@mastra/core/server';
import type { MiddlewareHandler } from 'hono';

import { getFactoryAuthUser, getFactoryAuthUserId } from './auth.js';
import type { UserProfile, UserProfilesStorage } from './storage/domains/user-profiles/base.js';

type User = NonNullable<Awaited<ReturnType<IUserProvider['getUser']>>>;

export type UserDirectory = Pick<IUserProvider, 'getUser'> & Partial<Pick<IUserProvider, 'getUsers'>>;

function asUser(profile: UserProfile): User {
  return { id: profile.id, name: profile.name, ...(profile.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}) };
}

/**
 * Remembers the profile of whoever is signed in, so the people behind sessions, cards and
 * audit events can be named later even when the auth provider can't look them up.
 */
export function createUserProfileRecorder(profiles: UserProfilesStorage): MiddlewareHandler {
  return async (c, next) => {
    const user = getFactoryAuthUser(c);
    const id = getFactoryAuthUserId(user);
    const name = user?.name?.trim() || user?.email?.trim();
    if (id && name) {
      void profiles
        .ensureReady()
        .then(() => profiles.remember({ id, name, ...(user?.avatarUrl ? { avatarUrl: user.avatarUrl } : {}) }))
        .catch(error => {
          console.warn('[factory] Failed to remember the signed-in user profile', {
            userId: id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }
    await next();
  };
}

/**
 * Names people from the profiles the Factory remembered first, then asks the auth provider
 * for anyone it never saw sign in.
 */
export function createUserDirectory(profiles: UserProfilesStorage, users: UserDirectory | undefined): UserDirectory {
  const remembered = async (userIds: string[]): Promise<Map<string, UserProfile>> => {
    try {
      await profiles.ensureReady();
      return await profiles.list(userIds);
    } catch (error) {
      console.warn('[factory] Failed to read remembered user profiles', {
        error: error instanceof Error ? error.message : String(error),
      });
      return new Map();
    }
  };

  return {
    async getUser(userId) {
      const profile = (await remembered([userId])).get(userId);
      if (profile) return asUser(profile);
      return users ? users.getUser(userId) : null;
    },
    async getUsers(userIds) {
      const known = await remembered(userIds);
      const missing = userIds.filter(userId => !known.has(userId));
      const looked = new Map<string, User>();
      if (users && missing.length > 0) {
        const found = users.getUsers
          ? await users.getUsers(missing)
          : await Promise.all(missing.map(userId => users.getUser(userId).catch(() => null)));
        for (const user of found) if (user) looked.set(user.id, user);
      }
      return userIds.map(userId => {
        const profile = known.get(userId);
        return profile ? asUser(profile) : (looked.get(userId) ?? null);
      });
    },
  };
}
