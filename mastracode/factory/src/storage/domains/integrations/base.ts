/**
 * Generic integration storage — the default persistence surface for
 * `FactoryIntegration`s.
 *
 * Most integrations persist the same three shapes: an org-owned OAuth
 * **connection**, **subscriptions** binding external objects to
 * sessions/threads, and per-`(org, user)` **settings**. This built-in domain
 * stores all three in shared collections keyed by `integration_id`, so an
 * integration author writes zero schema, zero DDL, and zero queries — and
 * org scoping is enforced by construction through the pre-scoped handle
 * returned by {@link IntegrationStorage.forIntegration}.
 *
 * Source-control integrations additionally use the shared, provider-scoped
 * source-control domain for installations, projects, and sessions.
 *
 * Payloads (`data` / `config`) are JSON documents typed per-integration via
 * the handle's generics. JSON round-trips exactly what JSON can represent:
 * store timestamps inside payloads as epoch millis or ISO strings, not
 * `Date`s.
 */

import { FactoryStorageDomain, UniqueViolationError } from '@mastra/core/storage';
import type { CollectionSchema, FactoryStorageOps } from '@mastra/core/storage';
import { createPlaintextFactorySecretEncryption } from '../../../secret-encryption.js';
import type { FactorySecretEncryption } from '../../../secret-encryption.js';

export const INTEGRATION_CONNECTIONS_SCHEMA: CollectionSchema = {
  name: 'integration_connections',
  columns: {
    id: { type: 'uuid-pk' },
    integration_id: { type: 'text' },
    org_id: { type: 'text' },
    /** Who connected it (audit only — never scopes reads). */
    user_id: { type: 'text', nullable: true },
    data: { type: 'json' },
    metadata: { type: 'json' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
  },
  uniqueIndexes: [{ name: 'integration_connections_integration_org_unique', columns: ['integration_id', 'org_id'] }],
};

/**
 * The subscriptions collection without its unique index: the shape registered while init removes
 * duplicate rows the index would reject, and the fallback when the index cannot be created.
 */
const INTEGRATION_SUBSCRIPTIONS_TABLE: CollectionSchema = {
  name: 'integration_subscriptions',
  columns: {
    id: { type: 'uuid-pk' },
    integration_id: { type: 'text' },
    org_id: { type: 'text' },
    /** Canonical external-object key the integration derives (e.g. `pr:{installation}:{repo}:{number}`). */
    target_key: { type: 'text' },
    session_id: { type: 'text', nullable: true },
    resource_id: { type: 'text', nullable: true },
    thread_id: { type: 'text', nullable: true },
    status: { type: 'text' },
    data: { type: 'json' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
  },
  indexes: [
    { name: 'integration_subscriptions_target_idx', columns: ['integration_id', 'target_key'] },
    { name: 'integration_subscriptions_org_idx', columns: ['integration_id', 'org_id'] },
  ],
};

/**
 * One row per external object, session and thread. Postgres (NULLS DISTINCT by default) and SQLite
 * both treat NULLs as distinct in a unique index, so rows without a session or thread, such as
 * GitHub provenance rows, never collide and the index needs no partial clause.
 */
const SUBSCRIPTION_SESSION_UNIQUE_INDEX = {
  name: 'integration_subscriptions_session_unique',
  columns: ['integration_id', 'target_key', 'session_id', 'thread_id'],
};

/** The subscriptions collection with the per-session unique index, as {@link IntegrationStorage.init} creates it. */
export const INTEGRATION_SUBSCRIPTIONS_SCHEMA: CollectionSchema = {
  ...INTEGRATION_SUBSCRIPTIONS_TABLE,
  uniqueIndexes: [SUBSCRIPTION_SESSION_UNIQUE_INDEX],
};

/** How many times init tries to create the per-session unique index before booting without it. */
const SUBSCRIPTION_INDEX_ATTEMPTS = 3;

/**
 * `data.source` values of subscriptions Factory creates for a change request the session opened.
 * Mirrors `isFactoryManagedAuthoringSubscription` in `integrations/github/webhook.ts`, which wakes
 * only these sessions on inline reviewer comments, plus GitLab's `auto-create-change-request`
 * (`integrations/gitlab/subscriptions.ts`). Kept here because storage must not import integrations.
 */
const MANAGED_AUTHORING_SOURCES: ReadonlySet<unknown> = new Set([
  'auto-gh-pr-create',
  'factory-pr-create',
  'auto-create-change-request',
]);

/** Whether a subscription row was created by Factory for a change request its session authored. */
function isManagedAuthoring(row: { data: unknown }): boolean {
  const data = row.data as { source?: unknown } | null;
  return MANAGED_AUTHORING_SOURCES.has(data?.source);
}

export const INTEGRATION_SETTINGS_SCHEMA: CollectionSchema = {
  name: 'integration_settings',
  columns: {
    id: { type: 'uuid-pk' },
    integration_id: { type: 'text' },
    org_id: { type: 'text' },
    user_id: { type: 'text' },
    config: { type: 'json' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' },
  },
  uniqueIndexes: [
    { name: 'integration_settings_integration_org_user_unique', columns: ['integration_id', 'org_id', 'user_id'] },
  ],
};

/** An integration's org-owned connection (typically the OAuth grant). */
export interface IntegrationConnection<TData> {
  id: string;
  orgId: string;
  /** Who connected it (audit only). */
  userId: string | null;
  data: TData;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

/** A subscription binding an external object to a session/thread. */
export interface IntegrationSubscription<TData> {
  id: string;
  orgId: string;
  targetKey: string;
  sessionId: string | null;
  resourceId: string | null;
  threadId: string | null;
  status: string;
  data: TData;
  createdAt: Date;
  updatedAt: Date;
}

export type CreateIntegrationSubscriptionInput<TData> = {
  orgId: string;
  targetKey: string;
  sessionId?: string | null;
  resourceId?: string | null;
  threadId?: string | null;
  /** Defaults to `'active'`. */
  status?: string;
} & ({} extends TData ? { data?: TData } : { data: TData });

/**
 * Typed query surface pre-scoped to one `integration_id`. Every read and
 * write is automatically filtered/stamped with the integration id, so an
 * integration cannot reach another integration's rows.
 */
export interface IntegrationStorageHandle<
  TConnection = Record<string, unknown>,
  TSettings = Record<string, unknown>,
  TSubscription = Record<string, unknown>,
> {
  readonly integrationId: string;
  connections: {
    /** The org's connection, or `null` when not connected. */
    get(orgId: string): Promise<IntegrationConnection<TConnection> | null>;
    /** Insert or replace the org's connection (one per org; `created_at` preserved on update). */
    upsert(
      orgId: string,
      input: { userId?: string | null; data: TConnection; metadata?: Record<string, unknown> },
    ): Promise<void>;
    /**
     * Atomic read-modify-write of the connection's `data` payload (token
     * rotation etc.). Returns the updated connection, or `null` when the org
     * has no connection.
     */
    update(orgId: string, fn: (data: TConnection) => TConnection): Promise<IntegrationConnection<TConnection> | null>;
    /** Remove the org's connection. Returns whether a row was deleted. */
    delete(orgId: string): Promise<boolean>;
  };
  subscriptions: {
    create(input: CreateIntegrationSubscriptionInput<TSubscription>): Promise<IntegrationSubscription<TSubscription>>;
    /** All subscriptions for an external object (webhook fan-out), optionally filtered by status. */
    listByTarget(targetKey: string, opts?: { status?: string }): Promise<IntegrationSubscription<TSubscription>[]>;
    listBySession(sessionId: string): Promise<IntegrationSubscription<TSubscription>[]>;
    listByThread(resourceId: string, threadId: string): Promise<IntegrationSubscription<TSubscription>[]>;
    updateStatus(id: string, status: string): Promise<void>;
    delete(id: string): Promise<boolean>;
    /** Targeted cleanup, always org-scoped. Returns the number of rows deleted. */
    deleteWhere(where: { orgId: string; targetKey?: string; sessionId?: string }): Promise<number>;
  };
  settings: {
    /** The `(org, user)` config, or `null` when never saved. */
    get(orgId: string, userId: string): Promise<TSettings | null>;
    /** Upsert the `(org, user)` config (`created_at` preserved on update). */
    save(orgId: string, userId: string, config: TSettings): Promise<void>;
  };
}

interface ConnectionRow extends Record<string, unknown> {
  id: string;
  integration_id: string;
  org_id: string;
  user_id: string | null;
  data: unknown;
  metadata: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

interface SubscriptionRow extends Record<string, unknown> {
  id: string;
  integration_id: string;
  org_id: string;
  target_key: string;
  session_id: string | null;
  resource_id: string | null;
  thread_id: string | null;
  status: string;
  data: unknown;
  created_at: Date;
  updated_at: Date;
}

/**
 * The built-in generic integration domain, written once against the
 * `FactoryStorageOps` surface — works on any `FactoryStorage` backend.
 */
export class IntegrationStorage extends FactoryStorageDomain {
  constructor(private readonly encryption: FactorySecretEncryption = createPlaintextFactorySecretEncryption()) {
    super('integrations');
  }

  /**
   * Create the collections, then re-encrypt connection and settings payloads written under an
   * older key. A throw here leaves the whole domain, and so every integration, unavailable.
   */
  async init(): Promise<void> {
    await this.ensureCollections([INTEGRATION_CONNECTIONS_SCHEMA, INTEGRATION_SETTINGS_SCHEMA]);
    await this.#ensureSubscriptions();
    const [connections, settings] = await Promise.all([
      this.ops.findMany<ConnectionRow>('integration_connections', {}),
      this.ops.findMany<{ id: string; config: unknown }>('integration_settings', {}),
    ]);
    await Promise.all([
      ...connections.map(row => this.#migrateValue('integration_connections', row.id, 'data')),
      ...settings.map(row => this.#migrateValue('integration_settings', row.id, 'config')),
    ]);
  }

  /**
   * Create the subscriptions collection with its per-session unique index. Databases written
   * before the index may hold duplicate rows, which make the index DDL throw on both adapters.
   * Duplicates are removed, and the index retried, only after the DDL fails, so a database without
   * duplicates pays one DDL round trip and no table scan. A retry also covers a server from before
   * the index inserting a duplicate during a deploy overlap, and replicas booting at once. When every
   * attempt fails, the collection is registered without the index so integrations keep working,
   * and the next boot tries again.
   */
  async #ensureSubscriptions(): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < SUBSCRIPTION_INDEX_ATTEMPTS; attempt++) {
      try {
        await this.ensureCollections([INTEGRATION_SUBSCRIPTIONS_SCHEMA]);
        return;
      } catch (error) {
        lastError = error;
      }
      if (attempt === SUBSCRIPTION_INDEX_ATTEMPTS - 1) break;
      try {
        // The failed DDL left the collection unregistered, and ops refuse unregistered collections.
        await this.ensureCollections([INTEGRATION_SUBSCRIPTIONS_TABLE]);
        const removed = await this.#removeDuplicateSubscriptions();
        if (removed > 0) {
          console.warn(`[factory] removed ${removed} duplicate integration subscriptions before indexing them`);
        }
      } catch (error) {
        lastError = error;
      }
    }
    await this.ensureCollections([INTEGRATION_SUBSCRIPTIONS_TABLE]);
    console.warn(
      `[factory] integration subscriptions stay without their unique index until a later start creates it: ${lastError instanceof Error ? lastError.message : lastError}`,
    );
  }

  /**
   * Delete all but one row per `(integration_id, target_key, session_id, thread_id)`. The row kept
   * is an `open` one first, then one Factory manages for a change request the session authored,
   * then the newest. When the kept row is not managed but a deleted one is, the kept row takes the
   * `data.source` of the best-ranked managed row, so the session still gets the managed handling of
   * inline reviewer comments in `integrations/github/webhook.ts`. The rest of its `data` stays.
   * Rows without a session or thread are left alone, as the index ignores them. A group spanning
   * several organizations is skipped and logged: deleting another organization's row is never
   * correct, so the index stays uncreated and init falls back to booting without it.
   *
   * Safe on every boot and from several replicas at once because the read, the source copies and
   * the deletes run in one transaction. On Postgres it is serializable, so a replica that raced
   * another one retries against the committed result and finds nothing left to delete. libSQL
   * ignores the isolation option; its transaction holds the client's single write lock, which
   * serializes it against every other writer on that client. Returns the number deleted.
   */
  async #removeDuplicateSubscriptions(): Promise<number> {
    return this.storage.withTransaction(
      async ops => {
        const rows = await ops.findMany<SubscriptionRow>('integration_subscriptions', {});
        const groups = new Map<string, SubscriptionRow[]>();
        for (const row of rows) {
          if (row.session_id === null || row.thread_id === null) continue;
          const key = JSON.stringify([row.integration_id, row.target_key, row.session_id, row.thread_id]);
          const group = groups.get(key);
          if (group) group.push(row);
          else groups.set(key, [row]);
        }
        const crossOrganization: Array<{ integration: string; target: string; session: string | null }> = [];
        const sourceFixes: Array<{ kept: SubscriptionRow; from: SubscriptionRow }> = [];
        const losers = [...groups.values()].flatMap(group => {
          if (group.length < 2) return [];
          if (new Set(group.map(row => row.org_id)).size > 1) {
            const [first] = group;
            crossOrganization.push({
              integration: first!.integration_id,
              target: first!.target_key,
              session: first!.session_id,
            });
            return [];
          }
          const [kept, ...rest] = [...group].sort(
            (a, b) =>
              Number(b.status === 'open') - Number(a.status === 'open') ||
              Number(isManagedAuthoring(b)) - Number(isManagedAuthoring(a)) ||
              b.created_at.getTime() - a.created_at.getTime() ||
              (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
          );
          const managed = rest.find(isManagedAuthoring);
          if (!isManagedAuthoring(kept!) && managed) sourceFixes.push({ kept: kept!, from: managed });
          return rest.map(row => row.id);
        });
        for (const { kept, from } of sourceFixes) {
          const data = (kept.data ?? {}) as Record<string, unknown>;
          const { source } = from.data as { source: unknown };
          await ops.updateMany('integration_subscriptions', { id: kept.id }, { data: { ...data, source } });
        }
        if (crossOrganization.length > 0) {
          // The rows are named so an operator can find and resolve them by hand: until then the
          // unique index cannot be created. Capped so one bad import cannot flood the log.
          console.warn(
            `[factory] ${crossOrganization.length} integration subscription groups share a session across organizations and keep their duplicates`,
            crossOrganization.slice(0, 20),
          );
        }
        if (losers.length === 0) return 0;
        return ops.deleteMany('integration_subscriptions', { id: { in: losers } });
      },
      { isolationLevel: 'serializable' },
    );
  }

  /**
   * Move every subscription still recorded under `fromResourceId` onto
   * `toResourceId`, across integrations. A rerun finds nothing to move.
   */
  async moveSubscriptionsToResource(input: { fromResourceId: string; toResourceId: string }): Promise<number> {
    return this.ops.updateMany(
      'integration_subscriptions',
      { resource_id: input.fromResourceId },
      { resource_id: input.toResourceId },
    );
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.ops.deleteMany('integration_subscriptions', {});
    await this.ops.deleteMany('integration_settings', {});
    await this.ops.deleteMany('integration_connections', {});
  }

  get #db(): FactoryStorageOps {
    return this.ops;
  }

  async #migrateValue(collection: string, id: string, column: 'data' | 'config'): Promise<void> {
    await this.#db.updateAtomic<Record<string, unknown>>(collection, { id }, async row => {
      const decrypted = await this.encryption.decrypt(row[column]);
      return decrypted.needsReencryption ? { [column]: await this.encryption.encrypt(decrypted.value) } : null;
    });
  }

  /** A typed handle pre-scoped to `integrationId`. */
  forIntegration<
    TConnection = Record<string, unknown>,
    TSettings = Record<string, unknown>,
    TSubscription = Record<string, unknown>,
  >(integrationId: string): IntegrationStorageHandle<TConnection, TSettings, TSubscription> {
    if (!integrationId) throw new Error('[IntegrationStorage] integrationId is required.');
    const db = () => this.#db;
    const scoped = { integration_id: integrationId };

    const mapConnection = async (row: ConnectionRow): Promise<IntegrationConnection<TConnection>> => ({
      id: row.id,
      orgId: row.org_id,
      userId: row.user_id,
      data: (await this.encryption.decrypt<TConnection>(row.data)).value,
      metadata: row.metadata ?? {},
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });

    const mapSubscription = (row: SubscriptionRow): IntegrationSubscription<TSubscription> => ({
      id: row.id,
      orgId: row.org_id,
      targetKey: row.target_key,
      sessionId: row.session_id,
      resourceId: row.resource_id,
      threadId: row.thread_id,
      status: row.status,
      data: row.data as TSubscription,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });

    return {
      integrationId,
      connections: {
        get: async orgId => {
          const row = await db().findOne<ConnectionRow>('integration_connections', { ...scoped, org_id: orgId });
          return row ? mapConnection(row) : null;
        },
        upsert: async (orgId, input) => {
          const where = { ...scoped, org_id: orgId };
          const encrypted = await this.encryption.encrypt(input.data);
          const update = async () =>
            db().updateMany('integration_connections', where, {
              user_id: input.userId ?? null,
              data: encrypted,
              metadata: input.metadata ?? {},
              updated_at: new Date(),
            });

          let lastError: unknown;
          for (let attempt = 0; attempt < 2; attempt++) {
            if ((await update()) > 0) return;

            const now = new Date();
            try {
              await db().insertOne<ConnectionRow>('integration_connections', {
                ...where,
                user_id: input.userId ?? null,
                data: encrypted,
                metadata: input.metadata ?? {},
                created_at: now,
                updated_at: now,
              });
              return;
            } catch (error) {
              if (!(error instanceof UniqueViolationError)) throw error;
              lastError = error;
            }
          }
          throw lastError;
        },
        update: async (orgId, fn) => {
          const row = await db().updateAtomic<ConnectionRow>(
            'integration_connections',
            { ...scoped, org_id: orgId },
            async current => {
              const data = (await this.encryption.decrypt<TConnection>(current.data)).value;
              return { data: await this.encryption.encrypt(fn(data)), updated_at: new Date() };
            },
          );
          return row ? mapConnection(row) : null;
        },
        delete: async orgId => {
          const deleted = await db().deleteMany('integration_connections', { ...scoped, org_id: orgId });
          return deleted > 0;
        },
      },
      subscriptions: {
        create: async input => {
          const now = new Date();
          const row = await db().insertOne<SubscriptionRow>('integration_subscriptions', {
            ...scoped,
            org_id: input.orgId,
            target_key: input.targetKey,
            session_id: input.sessionId ?? null,
            resource_id: input.resourceId ?? null,
            thread_id: input.threadId ?? null,
            status: input.status ?? 'active',
            data: input.data ?? {},
            created_at: now,
            updated_at: now,
          });
          return mapSubscription(row);
        },
        listByTarget: async (targetKey, opts) => {
          const rows = await db().findMany<SubscriptionRow>(
            'integration_subscriptions',
            { ...scoped, target_key: targetKey, ...(opts?.status !== undefined ? { status: opts.status } : {}) },
            { orderBy: [['created_at', 'asc']] },
          );
          return rows.map(mapSubscription);
        },
        listBySession: async sessionId => {
          const rows = await db().findMany<SubscriptionRow>(
            'integration_subscriptions',
            { ...scoped, session_id: sessionId },
            { orderBy: [['created_at', 'asc']] },
          );
          return rows.map(mapSubscription);
        },
        listByThread: async (resourceId, threadId) => {
          const rows = await db().findMany<SubscriptionRow>(
            'integration_subscriptions',
            { ...scoped, resource_id: resourceId, thread_id: threadId },
            { orderBy: [['created_at', 'asc']] },
          );
          return rows.map(mapSubscription);
        },
        updateStatus: async (id, status) => {
          await db().updateMany('integration_subscriptions', { ...scoped, id }, { status, updated_at: new Date() });
        },
        delete: async id => {
          const deleted = await db().deleteMany('integration_subscriptions', { ...scoped, id });
          return deleted > 0;
        },
        deleteWhere: async where => {
          return db().deleteMany('integration_subscriptions', {
            ...scoped,
            org_id: where.orgId,
            ...(where.targetKey !== undefined ? { target_key: where.targetKey } : {}),
            ...(where.sessionId !== undefined ? { session_id: where.sessionId } : {}),
          });
        },
      },
      settings: {
        get: async (orgId, userId) => {
          const row = await db().findOne<{ config: unknown }>('integration_settings', {
            ...scoped,
            org_id: orgId,
            user_id: userId,
          });
          return row ? (await this.encryption.decrypt<TSettings>(row.config)).value : null;
        },
        save: async (orgId, userId, config) => {
          const where = { ...scoped, org_id: orgId, user_id: userId };
          const encrypted = await this.encryption.encrypt(config);
          const update = async () =>
            db().updateMany('integration_settings', where, {
              config: encrypted,
              updated_at: new Date(),
            });

          let lastError: unknown;
          for (let attempt = 0; attempt < 2; attempt++) {
            if ((await update()) > 0) return;

            const now = new Date();
            try {
              await db().insertOne('integration_settings', {
                ...where,
                config: encrypted,
                created_at: now,
                updated_at: now,
              });
              return;
            } catch (error) {
              if (!(error instanceof UniqueViolationError)) throw error;
              lastError = error;
            }
          }
          throw lastError;
        },
      },
    };
  }
}
