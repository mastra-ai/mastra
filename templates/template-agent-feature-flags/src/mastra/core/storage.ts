import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expandConfig, isInMemoryConfig } from '@libsql/core/config';
import { encodeBaseUrl, parseUri } from '@libsql/core/uri';
import { LibSQLStore } from '@mastra/libsql';
import { PostgresStore } from '@mastra/pg';
import { parse as parsePostgresConnectionString } from 'pg-connection-string';

const STORAGE_ID = 'mastra-storage';
const TURSO_PROTOCOLS = ['libsql:', 'https:', 'http:', 'wss:', 'ws:'];
const POSTGRES_PROTOCOLS = ['postgres:', 'postgresql:'];

/** Detects a managed Mastra environment from its deployment indicators. */
export function isMastraPlatform(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.MASTRA_ENVIRONMENT_ID || env.MASTRA_ENVIRONMENT_NAME || env.MASTRA_PLATFORM_REGION);
}

/**
 * Selects and validates the configured LibSQL or PostgreSQL backend. Local development can use a file
 * database.
 */
export function createDatabaseStorage(env: NodeJS.ProcessEnv = process.env): LibSQLStore | PostgresStore {
  const explicit = env.DATABASE_PROVIDER?.trim();
  if (explicit && !['local', 'turso', 'neon', 'postgres'].includes(explicit)) {
    throw new Error('Set DATABASE_PROVIDER to local, turso, neon, or postgres.');
  }

  const tursoUrl = env.TURSO_DATABASE_URL?.trim();
  const tursoToken = env.TURSO_AUTH_TOKEN?.trim();
  const postgresUrl = env.DATABASE_URL?.trim();
  const tursoConfiguration = validateTursoConfiguration(tursoUrl, tursoToken);
  const validTurso = tursoConfiguration === 'valid';
  const postgresConnectionString =
    !explicit || explicit === 'postgres' || explicit === 'neon'
      ? preparePostgresConnectionString(postgresUrl)
      : undefined;

  if (!explicit && validTurso && postgresConnectionString) {
    throw new Error('Both Turso and PostgreSQL are configured. Set DATABASE_PROVIDER explicitly.');
  }

  let provider = explicit;
  if (!provider) {
    // Complete credentials take precedence over stale or partial configuration for the other driver.
    if (validTurso) provider = 'turso';
    else if (postgresConnectionString) provider = 'postgres';
    else if (tursoUrl || tursoToken) provider = 'turso';
    else if (postgresUrl) provider = 'postgres';
  }

  if (provider === 'turso') {
    if (tursoConfiguration === 'url-token') {
      throw new Error('Remove authToken from TURSO_DATABASE_URL and set TURSO_AUTH_TOKEN.');
    }
    if (!tursoUrl || !tursoToken) throw new Error('Turso requires TURSO_DATABASE_URL and TURSO_AUTH_TOKEN.');
    if (!validTurso) throw new Error('Invalid Turso connection configuration. Check TURSO_DATABASE_URL.');
    return createLibSQLStorage(tursoUrl, 'TURSO_DATABASE_URL', tursoToken);
  }

  if (provider === 'postgres' || provider === 'neon') {
    if (!postgresUrl) throw new Error('PostgreSQL requires DATABASE_URL.');
    if (!postgresConnectionString) {
      throw new Error('Invalid PostgreSQL connection configuration. Check DATABASE_URL.');
    }
    try {
      return new PostgresStore({ id: STORAGE_ID, connectionString: postgresConnectionString });
    } catch {
      throw new Error('Invalid PostgreSQL connection configuration. Check DATABASE_URL.');
    }
  }

  if (isMastraPlatform(env) || (!provider && env.NODE_ENV === 'production' && env.MASTRA_DEV !== 'true')) {
    throw new Error(
      'Configure Turso or PostgreSQL with DATABASE_PROVIDER and the managed database connection variables.',
    );
  }

  const root = env.MASTRA_PROJECT_ROOT || process.cwd();
  const localUrl = env.MASTRA_STORAGE_URL?.trim() || pathToFileURL(resolve(root, 'mastra.db')).href;
  validatePersistentFileUrl(localUrl);
  return createLibSQLStorage(localUrl, 'MASTRA_STORAGE_URL');
}

function isDatabaseUrl(value: string | undefined, protocols: readonly string[]): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return Boolean(url.hostname) && protocols.includes(url.protocol);
  } catch {
    return false;
  }
}

function preparePostgresConnectionString(url: string | undefined): string | undefined {
  if (!url || !isDatabaseUrl(url, POSTGRES_PROTOCOLS)) return undefined;
  try {
    const connection = new URL(url);
    for (const option of ['connectionTimeoutMillis', 'statement_timeout', 'query_timeout']) {
      const value = connection.searchParams.getAll(option).at(-1);
      if (value === undefined) {
        connection.searchParams.set(option, '30000');
      } else if (!/^\d+$/.test(value) || Number(value) > 2_147_483_647) {
        return undefined;
      } else if (option !== 'statement_timeout' && Number(value) === 0) {
        // Omit zero so pg does not start a client-side timer for the truthy string "0".
        connection.searchParams.delete(option);
      }
    }
    const { port } = parsePostgresConnectionString(connection.href);
    if (port) {
      const portNumber = Number(port);
      if (!/^\d+$/.test(port) || portNumber < 1 || portNumber > 65_535) return undefined;
    }
    return connection.href;
  } catch {
    return undefined;
  }
}

function validateTursoConfiguration(
  url: string | undefined,
  authToken: string | undefined,
): 'valid' | 'invalid' | 'url-token' {
  if (!url || !isDatabaseUrl(url, TURSO_PROTOCOLS)) return 'invalid';
  try {
    // Use the driver's URL parsing without opening a connection to an unselected database.
    if (parseUri(url).query?.pairs.some(({ key }) => key === 'authToken')) return 'url-token';
    if (!authToken) return 'invalid';
    const config = expandConfig({ url, authToken }, true);
    if (config.tls !== (config.scheme === 'https' || config.scheme === 'wss')) return 'invalid';
    encodeBaseUrl(config.scheme, config.authority, config.path);
    return 'valid';
  } catch {
    return 'invalid';
  }
}

function validatePersistentFileUrl(url: string): void {
  try {
    const config = expandConfig({ url }, true);
    if (url.startsWith('file:') && config.path && !isInMemoryConfig(config)) return;
  } catch {
    // Driver errors may include the URL.
  }
  throw new Error('MASTRA_STORAGE_URL must be a persistent file: URL.');
}

function createLibSQLStorage(url: string, variable: string, authToken?: string): LibSQLStore {
  try {
    return new LibSQLStore({ id: STORAGE_ID, url, authToken });
  } catch {
    throw new Error(`Invalid LibSQL connection configuration. Check ${variable}.`);
  }
}
