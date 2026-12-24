import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FactoryStorage } from '@mastra/core/storage';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createFactoryStorageForTests, isolatedPostgresSchemaForTests } from '../storage/test-utils.js';
import { readSettings, seedTestStore, TEST_SETTINGS_SCHEMA, testMigrations } from './__tests__/test-fixtures.js';
import { FACTORY_MIGRATIONS_SCHEMA, projectScopeKey } from './journal.js';
import type { MigrationScopeRow } from './journal.js';
import { runMigrations } from './runner.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '..', '..');
const usePostgres = process.env.FACTORY_TEST_STORAGE_BACKEND === 'postgres';

/** One persistent store the parent and a child process can both open. */
async function persistentStore(): Promise<{ url: string; storage: FactoryStorage }> {
  if (usePostgres) {
    const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;
    if (!postgresUrl) throw new Error('FACTORY_TEST_POSTGRES_URL is required for the Postgres test backend.');
    const url = await isolatedPostgresSchemaForTests(postgresUrl);
    const { PgFactoryStorage } = await import('@mastra/pg');
    return {
      url,
      storage: (await createFactoryStorageForTests(new PgFactoryStorage({ id: 'kill-parent', connectionString: url })))
        .storage,
    };
  }
  const directory = await mkdtemp(join(tmpdir(), 'factory-migrations-kill-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const url = `file:${join(directory, 'factory.db')}`;
  return {
    url,
    storage: (await createFactoryStorageForTests(new LibSQLFactoryStorage({ id: 'kill-parent', url }))).storage,
  };
}

type ChildMessage =
  | { type: 'committed'; scopeKey: string }
  | { type: 'in-batch'; settingsInBatch: number }
  | { type: 'finished' };

function nextMessage(child: ChildProcess, type: ChildMessage['type']): Promise<ChildMessage> {
  return new Promise((resolve, reject) => {
    const onMessage = (message: ChildMessage) => {
      if (message.type !== type) return;
      cleanup();
      resolve(message);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`Child exited (${code ?? signal}) before sending ${type}.`));
    };
    // A spawn failure emits `error` and may never emit `exit`.
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('error', onError);
    };
    child.on('message', onMessage);
    child.on('exit', onExit);
    child.on('error', onError);
  });
}

describe('migration runner after a killed process', () => {
  it('resumes a run whose process was killed mid-batch without duplicate or lost rows', async () => {
    const { url, storage } = await persistentStore();
    const seed = await seedTestStore(storage);

    let stderr = '';
    const child = spawn(process.execPath, ['--import', 'tsx', join(here, '__tests__', 'runner-kill.child.ts')], {
      cwd: packageRoot,
      env: { ...process.env, KILL_TEST_STORAGE_URL: url, KILL_TEST_BACKEND: usePostgres ? 'postgres' : 'libsql' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    child.stderr!.on('data', chunk => (stderr += String(chunk)));
    const exited = new Promise<NodeJS.Signals | null>(resolve => child.on('exit', (_code, signal) => resolve(signal)));
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });

    const first = (await nextMessage(child, 'committed').catch(error => {
      throw new Error(`${error.message}\n${stderr}`);
    })) as { scopeKey: string };
    const killedProject = seed.projects.find(
      project => projectScopeKey(project.orgId, project.factoryProjectId) === first.scopeKey,
    )!;

    // The app edits data while the migration is between batches: a value the first batch copied,
    // and the new field on a card in another project the migration has not reached.
    await storage.ensureCollections([TEST_SETTINGS_SCHEMA]);
    const [copied] = await readSettings(storage);
    expect(copied).toBeDefined();
    await storage.ops.updateMany(TEST_SETTINGS_SCHEMA.name, { card_id: copied!.card_id }, { setting: 'edited-by-app' });
    const other = seed.projects.find(project => project !== killedProject)!;
    const aheadCard = seed.expected.get(other.factoryProjectId)![0]!;
    await storage.ops.insertOne(TEST_SETTINGS_SCHEMA.name, {
      card_id: aheadCard,
      org_id: other.orgId,
      project_id: other.factoryProjectId,
      setting: 'app-value',
      source_revision: 2,
    });
    const beforeKill = await readSettings(storage);

    child.send('continue');
    const inBatch = (await nextMessage(child, 'in-batch')) as { settingsInBatch: number };
    expect(inBatch.settingsInBatch).toBeGreaterThan(beforeKill.length);
    child.kill('SIGKILL');
    expect(await exited).toBe('SIGKILL');

    // The killed batch's writes never committed.
    expect(await readSettings(storage)).toEqual(beforeKill);
    await storage.ensureCollections([FACTORY_MIGRATIONS_SCHEMA]);
    const interrupted = await storage.ops.findOne<MigrationScopeRow>(FACTORY_MIGRATIONS_SCHEMA.name, {
      migration_id: '0002_test_backfill',
      scope_key: first.scopeKey,
    });
    expect(interrupted).toMatchObject({ status: 'running', attempts: 1 });
    expect(interrupted!.cursor).not.toBeNull();

    // Wait out the dead process's lease, then finish in this process.
    await new Promise(resolve => setTimeout(resolve, 1_200));
    const report = await runMigrations({
      storage,
      migrations: testMigrations(),
      mode: 'apply',
      owner: 'kill-parent',
    });

    expect(report).toMatchObject({ outcome: 'finished', complete: true });
    const settings = await readSettings(storage);
    const ids = settings.map(row => row.card_id);
    expect(ids).toEqual([...seed.expected.values()].flat().sort());
    expect(new Set(ids).size).toBe(ids.length);
    const byId = new Map(settings.map(row => [row.card_id, row]));
    expect(byId.get(copied!.card_id)?.setting).toBe('edited-by-app');
    expect(byId.get(aheadCard)?.setting).toBe('app-value');
    const resumed = await storage.ops.findOne<MigrationScopeRow>(FACTORY_MIGRATIONS_SCHEMA.name, {
      migration_id: '0002_test_backfill',
      scope_key: first.scopeKey,
    });
    expect(resumed).toMatchObject({ status: 'done', attempts: 2 });
  }, 60_000);
});
