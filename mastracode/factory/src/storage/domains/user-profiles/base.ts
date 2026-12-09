import { FactoryStorageDomain } from '@mastra/core/storage';
import type { CollectionSchema } from '@mastra/core/storage';

/** How a person shows in the Factory: the name and picture they signed in with last. */
export interface UserProfile {
  id: string;
  name: string;
  avatarUrl?: string;
}

export const USER_PROFILES_SCHEMA: CollectionSchema = {
  name: 'user_profiles',
  columns: {
    id: { type: 'uuid-pk' },
    user_id: { type: 'text' },
    name: { type: 'text' },
    avatar_url: { type: 'text', nullable: true },
    updated_at: { type: 'timestamp' },
  },
  uniqueIndexes: [{ name: 'user_profiles_user_key', columns: ['user_id'] }],
};

/** How long a replica trusts its own last write before checking the shared row again. */
const SAVED_PROFILE_TTL_MS = 5 * 60_000;

interface UserProfileDbRow extends Record<string, unknown> {
  id: string;
  user_id: string;
  name: string;
  avatar_url: string | null;
  updated_at: Date;
}

/**
 * The profile of everyone who signed in to the Factory, keyed by their user id. Sessions,
 * channel threads and cards only keep a user id, and the auth provider can't always turn
 * one back into a person (Platform auth needs a credential that may list the org's
 * members, and people who left never resolve), so the Factory keeps its own copy.
 */
export class UserProfilesStorage extends FactoryStorageDomain {
  /**
   * What this process last saw stored per user, so a signed-in request skips the database while
   * it is fresh. Another replica may write in between, so entries expire and the row is reread.
   */
  readonly #saved = new Map<string, { signature: string; expiresAt: number }>();

  constructor() {
    super('user-profiles');
  }

  async init(): Promise<void> {
    await this.ensureCollections([USER_PROFILES_SCHEMA]);
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.ops.deleteMany('user_profiles', {});
    this.#saved.clear();
  }

  async remember(profile: UserProfile): Promise<void> {
    const name = profile.name.trim();
    if (!profile.id || !name) return;
    const avatarUrl = profile.avatarUrl?.trim() || null;
    const signature = JSON.stringify([name, avatarUrl]);
    const now = Date.now();
    const cached = this.#saved.get(profile.id);
    if (cached && cached.expiresAt > now && cached.signature === signature) return;
    const stored = await this.ops.findOne<UserProfileDbRow>('user_profiles', { user_id: profile.id });
    if (stored && JSON.stringify([stored.name, stored.avatar_url]) === signature) {
      this.#saved.set(profile.id, { signature, expiresAt: now + SAVED_PROFILE_TTL_MS });
      return;
    }
    await this.ops.upsertOne<UserProfileDbRow>('user_profiles', ['user_id'], {
      user_id: profile.id,
      name,
      avatar_url: avatarUrl,
      updated_at: new Date(),
    });
    this.#saved.set(profile.id, { signature, expiresAt: now + SAVED_PROFILE_TTL_MS });
  }

  async list(userIds: readonly string[]): Promise<Map<string, UserProfile>> {
    const ids = [...new Set(userIds)];
    if (ids.length === 0) return new Map();
    const rows = await this.ops.findMany<UserProfileDbRow>('user_profiles', { user_id: { in: ids } });
    return new Map(
      rows.map(row => [
        row.user_id,
        { id: row.user_id, name: row.name, ...(row.avatar_url ? { avatarUrl: row.avatar_url } : {}) },
      ]),
    );
  }
}
