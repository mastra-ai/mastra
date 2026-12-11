import { FactoryStorageDomain } from '@mastra/core/storage';
import type { CollectionSchema, FactoryStorageOps } from '@mastra/core/storage';

/**
 * A reverse index from a platform sender identity to a Mastra tenant.
 *
 * Inbound channel events (a Slack DM, a Discord mention, ...) carry only the
 * platform-side sender ids — there is no Mastra `(orgId, userId)` on the event.
 * Model credentials, however, resolve **per-tenant**, so a channel run cannot
 * load the sender's stored model credentials until we know which tenant the
 * sender is. This domain holds that mapping: an authenticated web user links
 * their platform account, and the dispatch seam reads it back to stamp the
 * tenant onto the run's request context.
 *
 * One row per `(platform, external_team_id, external_user_id)` — the same
 * platform user in two workspaces (two team ids) is two independent links, so
 * multi-workspace falls out of the key. `platform` is generic (`'slack'` today,
 * reusable for Discord/Telegram later). The `external_` prefix disambiguates
 * the platform-side ids from the tenant ids (`org_id` / `user_id`) that cohabit
 * the row.
 */
export interface ChannelAccountLink {
  /** Undefined for personal accounts (no organization). */
  orgId?: string;
  userId: string;
  /**
   * Which Factory project this sender's channel runs route to. Unset until
   * the user picks one (or the dispatch path auto-stamps their only factory).
   */
  defaultFactoryProjectId?: string;
  linkedAt: Date;
}

/** The reverse-lookup key: a platform sender identity. */
export interface ChannelAccountLinkKey {
  platform: string;
  externalTeamId: string;
  externalUserId: string;
}

/**
 * Human-readable labels for a linked identity, captured at link time (e.g.
 * from Slack OIDC id_token claims). Display-only — never part of the key.
 */
export interface ChannelAccountLinkNames {
  externalTeamName?: string;
  externalUserName?: string;
}

export const CHANNEL_ACCOUNT_LINKS_SCHEMA: CollectionSchema = {
  name: 'channel_account_links',
  columns: {
    id: { type: 'uuid-pk' },
    platform: { type: 'text' },
    external_team_id: { type: 'text' },
    external_user_id: { type: 'text' },
    org_id: { type: 'text', nullable: true },
    user_id: { type: 'text' },
    external_team_name: { type: 'text', nullable: true },
    external_user_name: { type: 'text', nullable: true },
    default_factory_project_id: { type: 'text', nullable: true },
    linked_at: { type: 'timestamp' },
  },
  uniqueIndexes: [
    {
      name: 'channel_account_links_sender_key',
      columns: ['platform', 'external_team_id', 'external_user_id'],
    },
  ],
  indexes: [
    {
      name: 'channel_account_links_org_linked_at_id_idx',
      columns: ['org_id', 'linked_at', 'id'],
    },
  ],
};

/**
 * Mentions the agent turned away because their sender had no account link,
 * kept so connecting the account can replay them. One row per sender and chat
 * thread: a second mention in the same thread replaces the first.
 */
export const CHANNEL_PENDING_MENTIONS_SCHEMA: CollectionSchema = {
  name: 'channel_pending_mentions',
  columns: {
    id: { type: 'uuid-pk' },
    platform: { type: 'text' },
    external_team_id: { type: 'text' },
    external_user_id: { type: 'text' },
    thread_id: { type: 'text' },
    message: { type: 'json' },
    created_at: { type: 'timestamp' },
  },
  uniqueIndexes: [
    {
      name: 'channel_pending_mentions_sender_thread_key',
      columns: ['platform', 'external_team_id', 'external_user_id', 'thread_id'],
    },
  ],
};

/** How long a turned-away mention waits for its sender to connect before it is dropped. */
export const PENDING_MENTION_TTL_MS = 24 * 60 * 60 * 1000;

/** A turned-away mention: the chat thread it was posted in and the serialized chat message. */
export interface ChannelPendingMention {
  threadId: string;
  message: unknown;
  createdAt: Date;
}

interface ChannelPendingMentionDbRow extends Record<string, unknown> {
  id: string;
  platform: string;
  external_team_id: string;
  external_user_id: string;
  thread_id: string;
  message: unknown;
  created_at: Date;
}

interface ChannelAccountLinkDbRow extends Record<string, unknown> {
  id: string;
  platform: string;
  external_team_id: string;
  external_user_id: string;
  org_id: string | null;
  user_id: string;
  external_team_name: string | null;
  external_user_name: string | null;
  default_factory_project_id: string | null;
  linked_at: Date;
}

function toLink(row: ChannelAccountLinkDbRow): ChannelAccountLink {
  return {
    ...(row.org_id ? { orgId: row.org_id } : {}),
    userId: row.user_id,
    ...(row.default_factory_project_id ? { defaultFactoryProjectId: row.default_factory_project_id } : {}),
    linkedAt: row.linked_at,
  };
}

/** A link row with its platform sender key, as listed for a tenant user. */
export interface ChannelAccountLinkEntry extends ChannelAccountLink, ChannelAccountLinkKey, ChannelAccountLinkNames {}

function toEntry(row: ChannelAccountLinkDbRow): ChannelAccountLinkEntry {
  return {
    ...toLink(row),
    platform: row.platform,
    externalTeamId: row.external_team_id,
    externalUserId: row.external_user_id,
    ...(row.external_team_name ? { externalTeamName: row.external_team_name } : {}),
    ...(row.external_user_name ? { externalUserName: row.external_user_name } : {}),
  };
}

export class ChannelIdentityStorage extends FactoryStorageDomain {
  constructor() {
    super('channel-identity');
  }

  async init(): Promise<void> {
    await this.ensureCollections([CHANNEL_ACCOUNT_LINKS_SCHEMA, CHANNEL_PENDING_MENTIONS_SCHEMA]);
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.ops.deleteMany('channel_account_links', {});
    await this.ops.deleteMany('channel_pending_mentions', {});
  }

  get #db(): FactoryStorageOps {
    return this.ops;
  }

  /**
   * Bind a platform sender identity to a Mastra tenant. Last-write-wins: a
   * re-link (e.g. the same Slack user connecting a different tenant) replaces
   * the stored tenant and refreshes `linkedAt`.
   */
  async saveAccountLink({
    platform,
    externalTeamId,
    externalUserId,
    orgId,
    userId,
    externalTeamName,
    externalUserName,
  }: ChannelAccountLinkKey &
    ChannelAccountLinkNames & { orgId?: string; userId: string }): Promise<ChannelAccountLink> {
    const row = await this.#db.upsertOne<ChannelAccountLinkDbRow>(
      'channel_account_links',
      ['platform', 'external_team_id', 'external_user_id'],
      {
        platform,
        external_team_id: externalTeamId,
        external_user_id: externalUserId,
        org_id: orgId ?? null,
        user_id: userId,
        external_team_name: externalTeamName ?? null,
        external_user_name: externalUserName ?? null,
        linked_at: new Date(),
      },
    );
    return toLink(row);
  }

  /**
   * Set (or clear, with `null`) which Factory project a link's channel runs
   * route to. The `userId` guard makes this self-service only — a caller can
   * never repoint another tenant's link. Returns whether a row was updated.
   *
   * Note: `saveAccountLink` deliberately omits this column from its upsert
   * row, so a re-link keeps the stored default.
   */
  async setDefaultFactory({
    platform,
    externalTeamId,
    externalUserId,
    userId,
    factoryProjectId,
  }: ChannelAccountLinkKey & { userId: string; factoryProjectId: string | null }): Promise<boolean> {
    const updated = await this.#db.updateMany(
      'channel_account_links',
      {
        user_id: userId,
        platform,
        external_team_id: externalTeamId,
        external_user_id: externalUserId,
      },
      { default_factory_project_id: factoryProjectId },
    );
    return updated > 0;
  }

  /** Resolve the tenant a platform sender is linked to, or `null` if unlinked. */
  async getAccountLink({
    platform,
    externalTeamId,
    externalUserId,
  }: ChannelAccountLinkKey): Promise<ChannelAccountLink | null> {
    const row = await this.#db.findOne<ChannelAccountLinkDbRow>('channel_account_links', {
      platform,
      external_team_id: externalTeamId,
      external_user_id: externalUserId,
    });
    return row ? toLink(row) : null;
  }

  /** Remove a platform sender's link. Returns whether a row was deleted. */
  async deleteAccountLink({ platform, externalTeamId, externalUserId }: ChannelAccountLinkKey): Promise<boolean> {
    const deleted = await this.#db.deleteMany('channel_account_links', {
      platform,
      external_team_id: externalTeamId,
      external_user_id: externalUserId,
    });
    return deleted > 0;
  }

  /**
   * All platform identities linked to a tenant user, for the "Connected
   * accounts" settings surface. Keyed by the tenant `userId` alone — a link
   * belongs to the person, and their personal/org context at link time does
   * not change who may see or sever it.
   */
  async listAccountLinksForUser(userId: string): Promise<ChannelAccountLinkEntry[]> {
    const rows = await this.#db.findMany<ChannelAccountLinkDbRow>('channel_account_links', { user_id: userId });
    return rows.map(toEntry);
  }

  /**
   * Remove one of the tenant user's own links, addressed by its sender key.
   * The `userId` guard makes the delete self-service only: a caller can never
   * sever another tenant's link even with a known sender key.
   */
  async deleteAccountLinkForUser({
    userId,
    platform,
    externalTeamId,
    externalUserId,
  }: ChannelAccountLinkKey & { userId: string }): Promise<boolean> {
    const deleted = await this.#db.deleteMany('channel_account_links', {
      user_id: userId,
      platform,
      external_team_id: externalTeamId,
      external_user_id: externalUserId,
    });
    return deleted > 0;
  }

  /**
   * Remember a mention turned away because its sender is unlinked, so
   * {@link takePendingMentions} can hand it back once they connect.
   */
  async savePendingMention({
    platform,
    externalTeamId,
    externalUserId,
    threadId,
    message,
  }: ChannelAccountLinkKey & { threadId: string; message: unknown }): Promise<void> {
    await this.#db.upsertOne<ChannelPendingMentionDbRow>(
      'channel_pending_mentions',
      ['platform', 'external_team_id', 'external_user_id', 'thread_id'],
      {
        platform,
        external_team_id: externalTeamId,
        external_user_id: externalUserId,
        thread_id: threadId,
        message,
        created_at: new Date(),
      },
    );
  }

  /**
   * Remove and return a sender's turned-away mentions, oldest first. Each row
   * is claimed by deleting it, so when two callers race (two replicas, a
   * repeated callback) every mention goes to exactly one of them. Mentions
   * older than {@link PENDING_MENTION_TTL_MS} are deleted, not returned.
   */
  async takePendingMentions({
    platform,
    externalTeamId,
    externalUserId,
  }: ChannelAccountLinkKey): Promise<ChannelPendingMention[]> {
    const rows = await this.#db.findMany<ChannelPendingMentionDbRow>(
      'channel_pending_mentions',
      { platform, external_team_id: externalTeamId, external_user_id: externalUserId },
      { orderBy: [['created_at', 'asc']] },
    );
    const cutoff = Date.now() - PENDING_MENTION_TTL_MS;
    const taken: ChannelPendingMention[] = [];
    for (const row of rows) {
      const claimed = (await this.#db.deleteMany('channel_pending_mentions', { id: row.id })) > 0;
      if (claimed && row.created_at.getTime() >= cutoff) {
        taken.push({ threadId: row.thread_id, message: row.message, createdAt: row.created_at });
      }
    }
    return taken;
  }
}
