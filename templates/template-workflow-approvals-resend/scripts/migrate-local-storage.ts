import { existsSync } from 'node:fs';
import { link, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { isMastraPlatform } from '../src/mastra/storage.ts';

async function migrateLocalStorage(): Promise<void> {
  const { DATABASE_PROVIDER, MASTRA_STORAGE_URL, TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, DATABASE_URL, REDIS_URL } =
    process.env;
  const provider = DATABASE_PROVIDER?.trim();
  if (isMastraPlatform() || MASTRA_STORAGE_URL || (provider && provider !== 'local')) return;
  if (!provider && [TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, DATABASE_URL, REDIS_URL].some(value => value?.trim())) return;

  const destination = join(process.cwd(), 'mastra.db');
  const legacy = join(process.cwd(), '.mastra', 'mastra.db');
  if (existsSync(destination) || !existsSync(legacy)) return;

  // The CLI can clear .mastra. Copy a complete SQLite snapshot, including committed WAL data, before invoking it.
  const directory = await mkdtemp(join(process.cwd(), '.approval-db-'));
  const copy = join(directory, 'mastra.db');
  const storage = new LibSQLFactoryStorage({ id: 'mastra-storage', url: pathToFileURL(legacy).href });
  try {
    const database = storage.authDatabase();
    if (database.dialect !== 'libsql') throw new Error('Expected LibSQL for the local database');
    const { client } = database;
    const sqlite = client as { execute(statement: { sql: string; args: string[] }): Promise<unknown> };
    await sqlite.execute({ sql: 'VACUUM INTO ?', args: [copy] });
    try {
      // Install the completed snapshot atomically without overwriting a database created by another launcher.
      await link(copy, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  } finally {
    try {
      await storage.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

try {
  await migrateLocalStorage();
} catch {
  console.error(
    'Unable to migrate .mastra/mastra.db. Stop any running server and check access to the project database.',
  );
  process.exitCode = 1;
}
