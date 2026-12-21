import { FactoryStorageDomain, UniqueViolationError } from '@mastra/core/storage';
import type { CollectionSchema } from '@mastra/core/storage';

export const NOTIFICATION_MODES = ['off', 'bell', 'system', 'both'] as const;
export type NotificationMode = (typeof NOTIFICATION_MODES)[number];

export interface UserPreferencesRecord {
  notifications: NotificationMode;
}

export const DEFAULT_USER_PREFERENCES: UserPreferencesRecord = { notifications: 'off' };

export const USER_PREFERENCES_SCHEMA: CollectionSchema = {
  name: 'user_preferences',
  columns: {
    id: { type: 'uuid-pk' },
    org_id: { type: 'text' },
    user_id: { type: 'text' },
    notifications: { type: 'text' },
    updated_at: { type: 'timestamp' },
  },
  uniqueIndexes: [{ name: 'user_preferences_org_user_key', columns: ['org_id', 'user_id'] }],
};

interface UserPreferencesDbRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  user_id: string;
  notifications: string;
  updated_at: Date;
}

function isNotificationMode(value: unknown): value is NotificationMode {
  return NOTIFICATION_MODES.some(mode => mode === value);
}

function toRecord(row: UserPreferencesDbRow): UserPreferencesRecord {
  return { notifications: isNotificationMode(row.notifications) ? row.notifications : 'off' };
}

/** Each user's own Factory preferences, such as how they hear about finished runs. */
export class UserPreferencesStorage extends FactoryStorageDomain {
  constructor() {
    super('user-preferences');
  }

  async init(): Promise<void> {
    await this.ensureCollections([USER_PREFERENCES_SCHEMA]);
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.ops.deleteMany('user_preferences', {});
  }

  async get({ orgId, userId }: { orgId: string; userId: string }): Promise<UserPreferencesRecord> {
    const row = await this.ops.findOne<UserPreferencesDbRow>('user_preferences', { org_id: orgId, user_id: userId });
    return row ? toRecord(row) : DEFAULT_USER_PREFERENCES;
  }

  async set({
    orgId,
    userId,
    notifications,
  }: {
    orgId: string;
    userId: string;
    notifications: NotificationMode;
  }): Promise<UserPreferencesRecord> {
    const where = { org_id: orgId, user_id: userId };
    const columns = { notifications, updated_at: new Date() };
    const update = () => this.ops.updateAtomic<UserPreferencesDbRow>('user_preferences', where, () => columns);
    const updated = await update();
    if (updated) return toRecord(updated);
    try {
      return toRecord(await this.ops.insertOne<UserPreferencesDbRow>('user_preferences', { ...where, ...columns }));
    } catch (error) {
      if (!(error instanceof UniqueViolationError)) throw error;
      const row = await update();
      if (!row) throw error;
      return toRecord(row);
    }
  }
}
