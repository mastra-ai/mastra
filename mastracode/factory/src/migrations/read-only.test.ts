import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FactoryStorage } from '@mastra/core/storage';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createFactoryStorageForTests, isolatedPostgresSchemaForTests } from '../storage/test-utils.js';
import {
  readSettings,
  seedTestStore,
  TEST_CARDS_SCHEMA,
  TEST_MARKERS_SCHEMA,
  testMigrations,
} from './__tests__/test-fixtures.js';
import type { TestSeed } from './__tests__/test-fixtures.js';
import type { FactoryMigrationContext } from './define.js';
import { bootstrapJournal, claimLease, FACTORY_MIGRATIONS_SCHEMA, projectScopeKey } from './journal.js';
import { runMigrations } from './runner.js';
import type { MigrationRunReport } from './runner.js';

const usePostgres = process.env.FACTORY_TEST_STORAGE_BACKEND === 'postgres';

interface TestStore {
  /** A connection set up the way the app sets one up: every domain registered. */
  app: FactoryStorage;
  /** A fresh connection with nothing registered, the way a migrate command starts. */
  inspector(): FactoryStorage;
}

async function openStore(): Promise<TestStore> {
  let url: string;
  let connect: (id: string) => FactoryStorage;
  if (usePostgres) {
    const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;
    if (!postgresUrl) throw new Error('FACTORY_TEST_POSTGRES_URL is required for the Postgres test backend.');
    url = await isolatedPostgresSchemaForTests(postgresUrl);
    const { PgFactoryStorage } = await import('@mastra/pg');
    connect = id => new PgFactoryStorage({ id, connectionString: url });
  } else {
    const directory = await mkdtemp(join(tmpdir(), 'factory-migrations-read-only-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    url = `file:${join(directory, 'factory.db')}`;
    connect = id => new LibSQLFactoryStorage({ id, url });
  }
  const app = (await createFactoryStorageForTests(connect('read-only-app'))).storage;
  return {
    app,
    inspector() {
      const storage = connect('read-only-inspector');
      onTestFinished(() => storage.close());
      return storage;
    },
  };
}

async function raw(storage: FactoryStorage, sql: string): Promise<Record<string, unknown>[]> {
  const database = storage.authDatabase!();
  if (database.dialect === 'postgres') {
    return (await (database.pool as { query(sql: string): Promise<{ rows: Record<string, unknown>[] }> }).query(sql))
      .rows;
  }
  if (database.dialect === 'libsql') {
    const result = await (database.client as { execute(sql: string): Promise<{ rows: object[] }> }).execute(sql);
    return result.rows.map(row => ({ ...row }));
  }
  throw new Error(`Unexpected dialect ${database.dialect}.`);
}

/** Every table with its columns, their types and nullability, and every index. */
async function catalog(storage: FactoryStorage): Promise<unknown> {
  if (usePostgres) {
    return {
      columns: await raw(
        storage,
        `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
          WHERE table_schema = current_schema() ORDER BY table_name, column_name`,
      ),
      indexes: await raw(
        storage,
        `SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema()
          ORDER BY tablename, indexname`,
      ),
    };
  }
  const objects = await raw(storage, `SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`);
  const columns: Record<string, unknown> = {};
  for (const object of objects.filter(row => row.type === 'table')) {
    columns[String(object.name)] = await raw(
      storage,
      `SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('${String(object.name)}') ORDER BY cid`,
    );
  }
  return { objects, columns };
}

async function tableNames(storage: FactoryStorage): Promise<string[]> {
  const rows = usePostgres
    ? await raw(
        storage,
        `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema()`,
      )
    : await raw(storage, `SELECT name FROM sqlite_master WHERE type = 'table'`);
  return rows.map(row => String(row.name)).sort();
}

/** Every row of every table, serialized, so any changed byte shows. */
async function rowsSnapshot(storage: FactoryStorage): Promise<Record<string, string[]>> {
  const snapshot: Record<string, string[]> = {};
  for (const table of await tableNames(storage)) {
    snapshot[table] = (await raw(storage, `SELECT * FROM "${table}"`)).map(row => JSON.stringify(row)).sort();
  }
  return snapshot;
}

async function snapshot(storage: FactoryStorage) {
  return { catalog: await catalog(storage), rows: await rowsSnapshot(storage) };
}

const migrations = testMigrations();

function inspect(storage: FactoryStorage, mode: 'status' | 'dry-run'): Promise<MigrationRunReport> {
  return runMigrations({ storage, migrations, mode, owner: 'inspector' });
}

/** Runs status and dry-run each from a fresh connection, proving neither changed the store. */
async function inspectUnchanged(store: TestStore): Promise<{ status: MigrationRunReport; dryRun: MigrationRunReport }> {
  const before = await snapshot(store.app);
  const status = await inspect(store.inspector(), 'status');
  expect(await snapshot(store.app)).toEqual(before);
  const dryRun = await inspect(store.inspector(), 'dry-run');
  expect(await snapshot(store.app)).toEqual(before);
  return { status, dryRun };
}

function keyOf(project: { orgId: string; factoryProjectId: string }): string {
  return projectScopeKey(project.orgId, project.factoryProjectId);
}

async function partlyMigrated(store: TestStore): Promise<TestSeed> {
  const seed = await seedTestStore(store.app);
  await runMigrations({ storage: store.app, migrations: migrations.slice(0, 1), mode: 'apply', owner: 'setup' });
  await runMigrations({
    storage: store.app,
    migrations,
    mode: 'apply',
    owner: 'setup',
    projectFilter: seed.projects[0]!,
  });
  return seed;
}

describe('read-only migration modes', () => {
  it('leave an empty store without a journal table, and report every entry pending', async () => {
    const store = await openStore();
    expect(await tableNames(store.app)).not.toContain(FACTORY_MIGRATIONS_SCHEMA.name);

    const { status, dryRun } = await inspectUnchanged(store);

    expect(await tableNames(store.app)).not.toContain(FACTORY_MIGRATIONS_SCHEMA.name);
    for (const report of [status, dryRun]) {
      expect(report).toMatchObject({ outcome: 'inspected', journal: 'missing', complete: false });
      expect(report.entries.map(entry => [entry.id, entry.status, entry.note])).toEqual([
        ['0001_test_schema', 'pending', 'journal not bootstrapped'],
        ['0002_test_backfill', 'pending', 'journal not bootstrapped'],
        ['0003_test_global', 'pending', 'journal not bootstrapped'],
      ]);
    }
    expect(dryRun.entries[0]!.missing?.map(missing => [missing.collection, missing.createdBy])).toEqual([
      ['migration_test_settings', '0001_test_schema'],
      ['migration_test_markers', '0001_test_schema'],
    ]);
  });

  it('change nothing on a bootstrapped store with pending work, lease and fence included', async () => {
    const store = await openStore();
    const seed = await seedTestStore(store.app);
    await bootstrapJournal(store.app);
    const control = () => store.app.ops.findOne(FACTORY_MIGRATIONS_SCHEMA.name, { migration_id: '__control__' });
    const before = await control();

    const { status, dryRun } = await inspectUnchanged(store);

    expect(await control()).toEqual(before);
    expect(status).toMatchObject({ outcome: 'inspected', journal: 'bootstrapped' });
    expect(status.leasedBy).toBeUndefined();
    expect(status.entries.map(entry => [entry.id, entry.status, entry.scopes.pending])).toEqual([
      ['0001_test_schema', 'pending', 1],
      ['0002_test_backfill', 'pending', seed.projects.length],
      ['0003_test_global', 'pending', 1],
    ]);
    // The backfill needs the collection 0001 creates, so it cannot be estimated yet.
    expect(dryRun.entries[1]).toMatchObject({
      missing: [{ collection: 'migration_test_settings', createdBy: '0001_test_schema' }],
    });
    expect(dryRun.entries[1]!.estimate).toBeUndefined();
  });

  it('report who holds the lease without touching it', async () => {
    const store = await openStore();
    await bootstrapJournal(store.app);
    const claim = await claimLease(store.app, { owner: 'other-run', ttlMs: 60_000 });
    expect(claim.claimed).toBe(true);
    const before = await store.app.ops.findOne(FACTORY_MIGRATIONS_SCHEMA.name, { migration_id: '__control__' });

    const { status } = await inspectUnchanged(store);

    expect(status.leasedBy?.owner).toBe('other-run');
    expect(await store.app.ops.findOne(FACTORY_MIGRATIONS_SCHEMA.name, { migration_id: '__control__' })).toEqual(
      before,
    );
  });

  it('estimate on a partly migrated store exactly the rows the next apply changes', async () => {
    const store = await openStore();
    const seed = await partlyMigrated(store);

    const { status, dryRun } = await inspectUnchanged(store);

    expect(status.entries.map(entry => [entry.id, entry.status, entry.scopes.done])).toEqual([
      ['0001_test_schema', 'done', 1],
      ['0002_test_backfill', 'pending', 1],
      ['0003_test_global', 'pending', 0],
    ]);
    const backfill = dryRun.entries[1]!;
    expect(backfill.missing).toBeUndefined();
    // The finished project is not estimated again.
    expect(Object.keys(backfill.estimate!.byScope).sort()).toEqual(seed.projects.slice(1).map(keyOf).sort());

    const settingsBefore = await readSettings(store.app);
    const report = await runMigrations({ storage: store.app, migrations, mode: 'apply', owner: 'setup' });
    expect(report.complete).toBe(true);
    const added = (await readSettings(store.app)).filter(
      row => !settingsBefore.some(existing => existing.card_id === row.card_id),
    );
    const addedByScope: Record<string, number> = {};
    for (const row of added) {
      const key = projectScopeKey(String(row.org_id), String(row.project_id));
      addedByScope[key] = (addedByScope[key] ?? 0) + 1;
    }
    expect(addedByScope).toEqual(backfill.estimate!.byScope);
    expect(backfill.estimate!.rows).toBe(added.length);
    expect(added.length).toBeGreaterThan(0);

    expect(dryRun.entries[2]!.estimate).toEqual({ rows: 1, unit: 'rows', byScope: { __store__: 1 } });
    await store.app.ensureCollections([TEST_MARKERS_SCHEMA]);
    expect(await store.app.ops.count!(TEST_MARKERS_SCHEMA.name, {})).toBe(1);
  });

  it('refuse to register a journal whose shape differs, instead of altering it', async () => {
    const store = await openStore();
    await bootstrapJournal(store.app);
    // Registering this table would drop the NOT NULL (Postgres) or rebuild the table (LibSQL).
    await raw(store.app, `ALTER TABLE "factory_migrations" ADD COLUMN "drifted" TEXT NOT NULL DEFAULT 'x'`);

    const { status, dryRun } = await inspectUnchanged(store);

    for (const report of [status, dryRun]) {
      expect(report.outcome).toBe('notInspectable');
      expect(report.error).toContain('undeclared column drifted is NOT NULL');
    }
  });

  it('report a used collection whose shape differs as missing, without altering it', async () => {
    const store = await openStore();
    await partlyMigrated(store);
    await raw(store.app, `ALTER TABLE "migration_test_cards" ADD COLUMN "legacy_flag" TEXT NOT NULL DEFAULT 'x'`);

    const { dryRun } = await inspectUnchanged(store);

    expect(dryRun.entries[1]!.missing).toEqual([
      expect.objectContaining({
        collection: 'migration_test_cards',
        reason: expect.stringContaining('undeclared column legacy_flag is NOT NULL'),
      }),
    ]);
    expect(dryRun.entries[1]!.estimate).toBeUndefined();
  });

  it('inspect a store whose projects table a newer release changed, without altering it', async () => {
    const store = await openStore();
    await partlyMigrated(store);
    // Registering factory_projects here would drop this NOT NULL (Postgres) or rebuild the table (LibSQL).
    await raw(store.app, `ALTER TABLE "factory_projects" ADD COLUMN "legacy_flag" TEXT NOT NULL DEFAULT 'x'`);

    const { status, dryRun } = await inspectUnchanged(store);

    for (const report of [status, dryRun]) {
      expect(report.outcome).toBe('inspected');
      expect(report.entries[1]).toMatchObject({ id: '0002_test_backfill', scopes: { done: 1, pending: 2 } });
    }
  });

  it('report columns a release would add to a used table, without adding them', async () => {
    const store = await openStore();
    await partlyMigrated(store);
    const widened = {
      ...TEST_CARDS_SCHEMA,
      columns: { ...TEST_CARDS_SCHEMA.columns, priority: { type: 'text' as const, nullable: true } },
    };
    const withNewColumn = migrations.map(migration =>
      migration.id === '0002_test_backfill' && migration.kind === 'data'
        ? { ...migration, uses: migration.uses.map(used => (used.name === widened.name ? widened : used)) }
        : migration,
    );
    const before = await snapshot(store.app);

    const dryRun = await runMigrations({
      storage: store.inspector(),
      migrations: withNewColumn,
      mode: 'dry-run',
      owner: 'inspector',
    });

    expect(await snapshot(store.app)).toEqual(before);
    expect(dryRun.entries[1]!.missing).toEqual([
      expect.objectContaining({
        collection: 'migration_test_cards',
        reason: 'migration_test_cards needs column priority is missing',
      }),
    ]);
  });

  it('report a residual check that throws as an entry error, and still estimate the other scopes', async () => {
    const store = await openStore();
    const seed = await partlyMigrated(store);
    const broken = seed.projects[1]!;
    const throwing = migrations.map(migration =>
      migration.id === '0002_test_backfill' && migration.kind === 'data'
        ? {
            ...migration,
            residual: async (ctx: FactoryMigrationContext) => {
              if (ctx.target.scope === 'project' && ctx.target.factoryProjectId === broken.factoryProjectId) {
                throw new Error('Residual query failed.');
              }
              return migration.residual(ctx);
            },
          }
        : migration,
    );

    const dryRun = await runMigrations({
      storage: store.inspector(),
      migrations: throwing,
      mode: 'dry-run',
      owner: 'inspector',
    });

    expect(dryRun.outcome).toBe('inspected');
    expect(dryRun.entries[1]!.errors).toEqual([{ scopeKey: keyOf(broken), error: 'Residual query failed.' }]);
    expect(Object.keys(dryRun.entries[1]!.estimate!.byScope)).toEqual([keyOf(seed.projects[2]!)]);
  });

  it('report an error instead of guessing when the backend cannot list tables', async () => {
    const store = await openStore();
    const storage = store.inspector();
    Object.defineProperty(storage, 'collectionExists', { value: undefined });
    const before = await snapshot(store.app);

    const report = await inspect(storage, 'status');

    expect(report).toMatchObject({ outcome: 'notInspectable', entries: [], complete: false });
    expect(report.error).toMatch(/cannot report which tables exist/);
    expect(await snapshot(store.app)).toEqual(before);
  });

  it('report a store without a journal as pending without reading its projects, as every boot does', async () => {
    const store = await openStore();
    await seedTestStore(store.app);
    const storage = store.inspector();
    // Listing projects reads the projects table through the raw database: a status read here mustn't.
    Object.defineProperty(storage, 'authDatabase', {
      value: () => {
        throw new Error('listed projects');
      },
    });

    const report = await inspect(storage, 'status');

    expect(report).toMatchObject({ outcome: 'inspected', journal: 'missing', complete: false });
    expect(report.entries.map(entry => [entry.id, entry.status])).toEqual([
      ['0001_test_schema', 'pending'],
      ['0002_test_backfill', 'pending'],
      ['0003_test_global', 'pending'],
    ]);
  });
});
