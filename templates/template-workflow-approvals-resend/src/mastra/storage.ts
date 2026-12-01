import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expandConfig, isInMemoryConfig } from '@libsql/core/config';
import type { FactoryStorage } from '@mastra/core/storage';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { PgFactoryStorage, PostgresStore } from '@mastra/pg';

const STORAGE_ID = 'mastra-storage';
const LOCAL_DATABASE_FILE = 'mastra.db';
const TURSO_PROTOCOLS = ['libsql:', 'https:', 'http:', 'wss:', 'ws:'];
const POSTGRES_PROTOCOLS = ['postgres:', 'postgresql:'];

export function isMastraPlatform(env: NodeJS.ProcessEnv = process.env): boolean {
  // MASTRA_PROJECT_ID is also used by the deploy CLI outside the platform.
  return Boolean(env.MASTRA_ENVIRONMENT_ID || env.MASTRA_ENVIRONMENT_NAME || env.MASTRA_PLATFORM_REGION);
}

function isDatabaseUrl(value: string | undefined, protocols: string[]): value is string {
  if (!value?.trim()) return false;
  try {
    const url = new URL(value);
    return Boolean(url.hostname) && protocols.includes(url.protocol);
  } catch {
    return false;
  }
}

function isPersistentFileUrl(value: string): boolean {
  if (!value.startsWith('file:')) return false;
  try {
    // Use the driver's URI parser so relative paths and percent escapes match the database SQLite opens.
    const config = expandConfig({ url: value }, true);
    return config.path.length > 0 && !isInMemoryConfig(config);
  } catch {
    return false;
  }
}

function defaultLocalDatabaseUrl(env: NodeJS.ProcessEnv): string {
  // Earlier versions opened the default file in the launcher's working directory.
  const directory = existsSync(LOCAL_DATABASE_FILE) ? process.cwd() : env.MASTRA_PROJECT_ROOT || process.cwd();
  return pathToFileURL(resolve(directory, LOCAL_DATABASE_FILE)).href;
}

function configurationError(missing: string[], invalid: string[]): never {
  const issues = [];
  if (missing.length) issues.push(`Missing database variables: ${missing.join(', ')}`);
  if (invalid.length) issues.push(`Invalid database variables: ${invalid.join(', ')}`);
  throw new Error(issues.join('. '));
}

/** Resolve managed credentials at runtime and share one native backend with approval and workflow storage. */
export function createDatabaseStorage(env: NodeJS.ProcessEnv = process.env): FactoryStorage {
  const platform = isMastraPlatform(env);
  const explicit = env.DATABASE_PROVIDER?.trim() || undefined;
  const tursoUrl = env.TURSO_DATABASE_URL;
  const tursoToken = env.TURSO_AUTH_TOKEN;
  const postgresUrl = env.DATABASE_URL;
  const hasTurso = Boolean(tursoUrl?.trim() || tursoToken?.trim());
  const hasPostgres = Boolean(postgresUrl?.trim());
  const validTursoUrl = isDatabaseUrl(tursoUrl, TURSO_PROTOCOLS);
  const validTurso = validTursoUrl && Boolean(tursoToken?.trim());
  const validPostgres = isDatabaseUrl(postgresUrl, POSTGRES_PROTOCOLS);

  if (explicit && !['local', 'turso', 'neon', 'postgres', 'redis'].includes(explicit)) {
    throw new Error('Set DATABASE_PROVIDER to local, turso, neon, or postgres.');
  }
  if (!explicit && validTurso && validPostgres) {
    throw new Error('Both Turso and PostgreSQL are configured. Set DATABASE_PROVIDER explicitly.');
  }

  const provider =
    explicit ??
    (validTurso ? 'turso' : validPostgres ? 'postgres' : hasTurso ? 'turso' : hasPostgres ? 'postgres' : undefined);

  if (provider === 'turso') {
    if (!validTurso) {
      const missing = [];
      if (!tursoUrl?.trim()) missing.push('TURSO_DATABASE_URL');
      if (!tursoToken?.trim()) missing.push('TURSO_AUTH_TOKEN');
      const invalid = tursoUrl?.trim() && !validTursoUrl ? ['TURSO_DATABASE_URL'] : [];
      configurationError(missing, invalid);
    }
    return createLibSQLStorage(tursoUrl, 'TURSO_DATABASE_URL', tursoToken);
  }

  if (provider === 'postgres' || provider === 'neon') {
    if (!validPostgres) {
      configurationError(hasPostgres ? [] : ['DATABASE_URL'], hasPostgres ? ['DATABASE_URL'] : []);
    }
    try {
      const connection = new URL(postgresUrl);
      // Bound pool acquisition, server execution, and a lost response at the PostgreSQL driver.
      for (const option of ['connectionTimeoutMillis', 'statement_timeout', 'query_timeout']) {
        if (!connection.searchParams.has(option)) connection.searchParams.set(option, '30000');
      }
      return new PgFactoryStorage({ store: new PostgresStore({ id: STORAGE_ID, connectionString: connection.href }) });
    } catch {
      throw new Error('Invalid PostgreSQL connection configuration. Check DATABASE_URL.');
    }
  }

  if (provider === 'redis' || (!provider && env.REDIS_URL?.trim())) {
    throw new Error(
      'Redis lacks the required transactional approval storage. Set DATABASE_PROVIDER to a supported provider.',
    );
  }
  if (platform) {
    if (provider === 'local') {
      throw new Error(
        'DATABASE_PROVIDER=local requires a persistent file outside Mastra Platform. Set DATABASE_PROVIDER to turso, neon, or postgres.',
      );
    }
    throw new Error(
      'No managed database configured. Set DATABASE_PROVIDER and attach a database that supplies TURSO_DATABASE_URL and TURSO_AUTH_TOKEN, or DATABASE_URL.',
    );
  }

  const localUrl = env.MASTRA_STORAGE_URL || defaultLocalDatabaseUrl(env);
  // Older installations used MASTRA_STORAGE_URL for any LibSQL URL.
  if (provider === 'local' && !isPersistentFileUrl(localUrl)) {
    throw new Error('DATABASE_PROVIDER=local requires a persistent file: URL in MASTRA_STORAGE_URL.');
  }
  if (!provider && localUrl.startsWith('file:') && !isPersistentFileUrl(localUrl)) {
    throw new Error('MASTRA_STORAGE_URL must name a persistent database.');
  }
  return createLibSQLStorage(localUrl, 'MASTRA_STORAGE_URL');
}

function createLibSQLStorage(url: string, variable: string, authToken?: string): FactoryStorage {
  try {
    return new LibSQLFactoryStorage({ id: STORAGE_ID, url, authToken });
  } catch {
    throw new Error(`Invalid LibSQL connection configuration. Check ${variable}.`);
  }
}
