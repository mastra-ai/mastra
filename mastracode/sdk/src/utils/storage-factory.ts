/**
 * Storage factory — creates the appropriate storage backend based on resolved config.
 *
 * If PG is selected but fails to connect, falls back to LibSQL so the TUI
 * can start and the user can fix the connection via /settings.
 */

import type { MastraCompositeStore, RetentionConfig } from '@mastra/core/storage';
import type { MastraVector } from '@mastra/core/vector';
import { LibSQLStore, LibSQLVector } from '@mastra/libsql';

import type { StorageConfig, PgStorageConfig } from './project.js';
import { getDatabasePath, getVectorDatabasePath } from './project.js';
import { DEFAULT_RETENTION } from './storage-maintenance.js';

export const MASTRA_CODE_LOCAL_PRAGMAS = {
  cacheSize: -128000,
  mmapSize: 536870912,
};

/**
 * Construct a LibSQL store for an arbitrary url/authToken, applying the same
 * local pragmas the default factory uses.
 */
export function buildLibSQLStore(opts: {
  id?: string;
  url: string;
  authToken?: string;
  retention?: RetentionConfig;
}): MastraCompositeStore {
  return new LibSQLStore({
    id: opts.id ?? 'mastra-code-storage',
    url: opts.url,
    ...(opts.authToken ? { authToken: opts.authToken } : {}),
    ...(opts.retention ? { retention: opts.retention } : {}),
    localPragmas: MASTRA_CODE_LOCAL_PRAGMAS,
  });
}

/** Construct a LibSQL vector store for an arbitrary url/authToken. */
export function buildLibSQLVector(opts: { id?: string; url: string; authToken?: string }): MastraVector {
  return new LibSQLVector({
    id: opts.id ?? 'mastra-code-vectors',
    url: opts.url,
    ...(opts.authToken ? { authToken: opts.authToken } : {}),
  });
}

export interface StorageResult {
  storage: MastraCompositeStore;
  /** The effective backend after any fallback logic has run. */
  backend: 'libsql' | 'pg';
  /** Non-null when PG was requested but failed — contains a user-facing warning. */
  warning?: string;
}

function createFallbackLibSQL(): MastraCompositeStore {
  return buildLibSQLStore({ url: `file:${getDatabasePath()}`, retention: DEFAULT_RETENTION });
}

/**
 * Create a storage instance from the resolved config.
 *
 * - `libsql` backend → LibSQLStore (always available)
 * - `pg` backend → PostgresStore, falls back to LibSQL on connection failure
 */
export async function createStorage(config: StorageConfig): Promise<StorageResult> {
  if (config.backend === 'pg') {
    return createPgStorage(config);
  }

  // Default: LibSQL
  return {
    storage: buildLibSQLStore({ url: config.url, authToken: config.authToken, retention: DEFAULT_RETENTION }),
    backend: 'libsql',
  };
}

async function createPgStorage(config: PgStorageConfig): Promise<StorageResult> {
  // No connection info → fall back with guidance
  if (!config.connectionString && !config.host) {
    return {
      storage: createFallbackLibSQL(),
      backend: 'libsql',
      warning:
        'PostgreSQL backend selected but no connection info configured. ' +
        'Using LibSQL fallback. Set a connection string via /settings.',
    };
  }

  // Only Postgres users pay for loading the pg driver.
  const { PostgresStore } = await import('@mastra/pg');
  const base = {
    id: 'mastra-code-storage' as const,
    retention: DEFAULT_RETENTION,
    ...(config.schemaName ? { schemaName: config.schemaName } : {}),
    ...(config.disableInit ? { disableInit: config.disableInit } : {}),
    ...(config.skipDefaultIndexes ? { skipDefaultIndexes: config.skipDefaultIndexes } : {}),
  };

  const store = config.connectionString
    ? new PostgresStore({ ...base, connectionString: config.connectionString })
    : new PostgresStore({
        ...base,
        host: config.host!,
        port: config.port,
        database: config.database,
        user: config.user,
        password: config.password,
      });

  // Test the connection before committing — if it fails, fall back to LibSQL
  // so the user can fix the config via /settings.
  try {
    await store.init();
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    const target = config.connectionString ?? `${config.host}:${config.port ?? 5432}`;
    try {
      await store.close();
    } catch {
      // ignore cleanup errors
    }
    return {
      storage: createFallbackLibSQL(),
      backend: 'libsql',
      warning:
        `Failed to connect to PostgreSQL at ${target}: ${msg}\n` +
        'Using LibSQL fallback. Fix the connection via /settings.',
    };
  }

  return { storage: store, backend: 'pg' };
}

/**
 * Create a vector store for recall search.
 * Uses a separate LibSQL file to avoid bloating the main storage DB with embedding data.
 * For PG backends, the tables live in the same database, but the returned `PgVector`
 * opens its own connection pool; release it with {@link closeVectorStore}.
 */
export async function createVectorStore(
  config: StorageConfig,
  effectiveBackend: 'libsql' | 'pg' = config.backend,
): Promise<MastraVector | undefined> {
  if (effectiveBackend === 'pg') {
    const pgConfig = config as PgStorageConfig;
    if (!pgConfig.connectionString && !pgConfig.host) return undefined;

    const { PgVector } = await import('@mastra/pg');
    const pgVector = new PgVector({
      id: 'mastra-code-vectors',
      connectionString:
        pgConfig.connectionString ??
        `postgresql://${pgConfig.user}:${pgConfig.password}@${pgConfig.host}:${pgConfig.port ?? 5432}/${pgConfig.database}`,
    });
    vectorClosers.set(pgVector, () => pgVector.disconnect());
    return pgVector;
  }

  // LibSQL: separate file for vectors. Per-tenant configs supply an explicit
  // vectorUrl so each tenant's recall vectors are isolated; otherwise use the
  // shared default file.
  const libsqlConfig = config as { vectorUrl?: string; vectorAuthToken?: string };
  const libsqlVector = buildLibSQLVector({
    url: libsqlConfig.vectorUrl ?? `file:${getVectorDatabasePath()}`,
    authToken: libsqlConfig.vectorAuthToken,
  });
  vectorClosers.set(libsqlVector, async () => {
    if (libsqlVector instanceof LibSQLVector) await libsqlVector.close();
  });
  return libsqlVector;
}

const vectorClosers = new WeakMap<MastraVector, () => Promise<void>>();

/**
 * Releases the connection of a vector store made by {@link createVectorStore}.
 * A no-op for any other vector store, so a caller-supplied one stays open.
 */
export async function closeVectorStore(vector: MastraVector): Promise<void> {
  const close = vectorClosers.get(vector);
  vectorClosers.delete(vector);
  await close?.();
}
