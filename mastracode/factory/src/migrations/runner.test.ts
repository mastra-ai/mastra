import type { FactoryStorage } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';
import { createSharedFactoryDatabaseForTests } from '../storage/test-utils.js';
import {
  insertTestCard,
  insertTestProject,
  readSettings,
  seedTestStore,
  TEST_CARDS_SCHEMA,
  TEST_MARKERS_SCHEMA,
  testMigrations,
} from './__tests__/test-fixtures.js';
import type { TestMigrationHooks, TestSeed } from './__tests__/test-fixtures.js';
import type { FactoryMigrationContext } from './define.js';
import {
  bootstrapJournal,
  CONTROL_MIGRATION_ID,
  FACTORY_MIGRATIONS_SCHEMA,
  GLOBAL_SCOPE_KEY,
  projectScopeKey,
} from './journal.js';
import type { MigrationScopeRow } from './journal.js';
import { runMigrations, summarizeMigrations } from './runner.js';
import type { RunMigrationsOptions } from './runner.js';

async function store(id = 'runner'): Promise<FactoryStorage> {
  const database = await createSharedFactoryDatabaseForTests();
  return (await database.connect(id)).storage;
}

async function twoStores(): Promise<[FactoryStorage, FactoryStorage]> {
  const database = await createSharedFactoryDatabaseForTests();
  return [(await database.connect('runner-a')).storage, (await database.connect('runner-b')).storage];
}

function apply(storage: FactoryStorage, hooks: TestMigrationHooks = {}, options: Partial<RunMigrationsOptions> = {}) {
  return runMigrations({ storage, migrations: testMigrations(hooks), mode: 'apply', owner: 'runner-a', ...options });
}

async function journal(storage: FactoryStorage): Promise<MigrationScopeRow[]> {
  return storage.ops.findMany<MigrationScopeRow>(
    FACTORY_MIGRATIONS_SCHEMA.name,
    {},
    {
      orderBy: [
        ['migration_id', 'asc'],
        ['scope_key', 'asc'],
      ],
    },
  );
}

async function scopeRows(storage: FactoryStorage, migrationId: string): Promise<Map<string, MigrationScopeRow>> {
  const rows = await storage.ops.findMany<MigrationScopeRow>(FACTORY_MIGRATIONS_SCHEMA.name, {
    migration_id: migrationId,
  });
  return new Map(rows.map(row => [row.scope_key, row]));
}

function keyOf(project: { orgId: string; factoryProjectId: string }): string {
  return projectScopeKey(project.orgId, project.factoryProjectId);
}

function expectedCards(seed: TestSeed): string[] {
  return [...seed.expected.values()].flat().sort();
}

async function copiedCards(storage: FactoryStorage): Promise<string[]> {
  return (await readSettings(storage)).map(row => row.card_id);
}

async function barrierMarker(storage: FactoryStorage) {
  await storage.ensureCollections([TEST_MARKERS_SCHEMA]);
  return storage.ops.findOne(TEST_MARKERS_SCHEMA.name, { id: 'barrier' });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => (resolve = done));
  return { promise, resolve };
}

async function sql(storage: FactoryStorage, text: string): Promise<Record<string, unknown>[]> {
  const database = storage.authDatabase!();
  if (database.dialect === 'postgres') {
    return (await (database.pool as { query: (q: string) => Promise<{ rows: Record<string, unknown>[] }> }).query(text))
      .rows;
  }
  const { rows } = await (database.client as { execute: (q: string) => Promise<{ rows: unknown[] }> }).execute(text);
  return rows.map(row => ({ ...(row as Record<string, unknown>) }));
}

/** The names of a table's live indexes. */
async function liveIndexes(storage: FactoryStorage, table: string): Promise<string[]> {
  const rows =
    storage.authDatabase!().dialect === 'postgres'
      ? await sql(
          storage,
          `SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND tablename = '${table}'`,
        )
      : await sql(storage, `PRAGMA index_list("${table}")`);
  return rows.map(row => String(row.name));
}

/** The live columns of a table with whether each is NOT NULL, read from the catalog. */
async function liveColumns(storage: FactoryStorage, table: string): Promise<Map<string, boolean>> {
  const postgres = storage.authDatabase!().dialect === 'postgres';
  const rows = postgres
    ? await sql(
        storage,
        `SELECT column_name AS name, is_nullable = 'NO' AS not_null FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = '${table}'`,
      )
    : await sql(storage, `SELECT name, "notnull" AS not_null FROM pragma_table_info('${table}')`);
  return new Map(rows.map(row => [String(row.name), row.not_null === true || Number(row.not_null) === 1]));
}

describe('migration runner', () => {
  it('runs every entry in order for every project in every org, and a second run changes nothing', async () => {
    const storage = await store();
    const seed = await seedTestStore(storage);

    const report = await apply(storage);

    expect(report).toMatchObject({ outcome: 'finished', complete: true, partial: false });
    const schema = (await scopeRows(storage, '0001_test_schema')).get(GLOBAL_SCOPE_KEY);
    const backfill = await scopeRows(storage, '0002_test_backfill');
    const global = (await scopeRows(storage, '0003_test_global')).get(GLOBAL_SCOPE_KEY);
    expect(schema?.status).toBe('done');
    expect(global?.status).toBe('done');
    expect(new Set(seed.projects.map(project => project.orgId))).toEqual(new Set(['org-a', 'org-b']));
    expect(seed.projects.some(project => project.dormant)).toBe(true);
    expect([...backfill.keys()].sort()).toEqual(seed.projects.map(keyOf).sort());
    for (const project of seed.projects) {
      const row = backfill.get(keyOf(project))!;
      expect(row).toMatchObject({ status: 'done', attempts: 1, cursor: null, error: null });
      expect(row.started_at!.getTime()).toBeGreaterThanOrEqual(schema!.finished_at!.getTime());
      expect(global!.started_at!.getTime()).toBeGreaterThanOrEqual(row.finished_at!.getTime());
    }
    expect(await copiedCards(storage)).toEqual(expectedCards(seed));
    expect(await barrierMarker(storage)).not.toBeNull();

    const journalBefore = (await journal(storage)).filter(row => row.migration_id !== CONTROL_MIGRATION_ID);
    const settingsBefore = await readSettings(storage);
    const again = await apply(storage);
    expect(again).toMatchObject({ outcome: 'finished', complete: true });
    expect((await journal(storage)).filter(row => row.migration_id !== CONTROL_MIGRATION_ID)).toEqual(journalBefore);
    expect(await readSettings(storage)).toEqual(settingsBefore);
  });

  it('lets other projects finish when one fails, and holds the next global entry until it is fixed', async () => {
    const storage = await store();
    const seed = await seedTestStore(storage);
    const broken = seed.projects[2]!;
    await insertTestCard(storage.ops, {
      id: 'p2-poison',
      org_id: broken.orgId,
      project_id: broken.factoryProjectId,
      metadata: { setting: 'p2-poison', poison: true },
    });

    const report = await apply(storage);

    expect(report).toMatchObject({ outcome: 'finished', complete: false });
    expect(report.entries.find(entry => entry.id === '0002_test_backfill')).toMatchObject({
      status: 'failed',
      scopes: { done: 2, failed: 1 },
    });
    expect(report.entries.find(entry => entry.id === '0003_test_global')?.status).toBe('pending');
    const backfill = await scopeRows(storage, '0002_test_backfill');
    for (const project of seed.projects.slice(0, 2)) expect(backfill.get(keyOf(project))?.status).toBe('done');
    expect(backfill.get(keyOf(broken))).toMatchObject({ status: 'failed', error: 'Card p2-poison cannot be copied.' });
    expect((await scopeRows(storage, '0003_test_global')).size).toBe(0);
    expect(await barrierMarker(storage)).toBeNull();

    await storage.ops.updateMany(TEST_CARDS_SCHEMA.name, { id: 'p2-poison' }, { metadata: { setting: 'p2-poison' } });
    const fixed = await apply(storage);

    expect(fixed).toMatchObject({ outcome: 'finished', complete: true });
    expect((await scopeRows(storage, '0002_test_backfill')).get(keyOf(broken))).toMatchObject({
      status: 'done',
      attempts: 2,
      error: null,
    });
    expect((await scopeRows(storage, '0003_test_global')).get(GLOBAL_SCOPE_KEY)?.status).toBe('done');
    expect(await copiedCards(storage)).toEqual([...expectedCards(seed), 'p2-poison'].sort());
  });

  it('keeps values the app writes during the run and rescans for rows edited behind the cursor', async () => {
    const storage = await store();
    const seed = await seedTestStore(storage);
    const project = seed.projects[0]!;
    const firstBatches: (string | undefined)[] = [];
    let wroteAhead = false;
    let editedBehind = false;

    const report = await apply(storage, {
      async beforeBackfillBatch(ctx: FactoryMigrationContext) {
        if (ctx.target.scope !== 'project' || ctx.target.factoryProjectId !== project.factoryProjectId) return;
        if (!ctx.cursor) firstBatches.push('scan');
        if (!wroteAhead) {
          wroteAhead = true;
          // The new release writes the new field before the scan reaches this card.
          await ctx.ops.insertOne('migration_test_settings', {
            card_id: 'p0-terminal',
            org_id: project.orgId,
            project_id: project.factoryProjectId,
            setting: 'app-value',
            source_revision: 2,
          });
        } else if (ctx.cursor?.id === 'p0-terminal' && !editedBehind) {
          editedBehind = true;
          // A card the scan already passed gains a setting through the old field.
          await ctx.ops.updateMany(
            TEST_CARDS_SCHEMA.name,
            { id: 'p0-open-3' },
            { metadata: { setting: 'late' }, revision: 2 },
          );
        }
      },
    });

    expect(report).toMatchObject({ outcome: 'finished', complete: true });
    expect(editedBehind).toBe(true);
    expect(firstBatches).toEqual(['scan', 'scan']);
    const settings = new Map((await readSettings(storage)).map(row => [row.card_id, row]));
    expect(settings.get('p0-terminal')).toMatchObject({ setting: 'app-value', source_revision: 2 });
    expect(settings.get('p0-open-3')).toMatchObject({ setting: 'late', source_revision: 2 });
    expect((await scopeRows(storage, '0002_test_backfill')).get(keyOf(project))?.status).toBe('done');
  });

  it('does not record done while residual rows remain', async () => {
    const storage = await store();
    const seed = await seedTestStore(storage);
    const project = seed.projects[1]!;

    const report = await apply(storage, { skipCardIds: new Set(['p1-open-1']) });

    expect(report.complete).toBe(false);
    expect((await scopeRows(storage, '0002_test_backfill')).get(keyOf(project))).toMatchObject({
      status: 'failed',
      error: 'Residual rows remain: 1 still need this migration after 3 full scans.',
    });
    expect((await scopeRows(storage, '0003_test_global')).size).toBe(0);

    expect(await apply(storage)).toMatchObject({ complete: true });
    expect(await copiedCards(storage)).toEqual(expectedCards(seed));
  });

  it('runs a project created mid-run before the entry counts as finished', async () => {
    const storage = await store();
    const seed = await seedTestStore(storage);
    let created: string | undefined;

    const report = await apply(storage, {
      async beforeBackfillBatch(ctx) {
        if (created) return;
        created = await insertTestProject(ctx.ops, 'org-c');
        await insertTestCard(ctx.ops, {
          id: 'late-project-card',
          org_id: 'org-c',
          project_id: created,
          metadata: { setting: 'late-project' },
        });
      },
    });

    expect(report).toMatchObject({ outcome: 'finished', complete: true });
    const lateKey = projectScopeKey('org-c', created!);
    const backfill = await scopeRows(storage, '0002_test_backfill');
    expect(backfill.size).toBe(seed.projects.length + 1);
    expect(backfill.get(lateKey)?.status).toBe('done');
    const global = (await scopeRows(storage, '0003_test_global')).get(GLOBAL_SCOPE_KEY)!;
    expect(global.started_at!.getTime()).toBeGreaterThanOrEqual(backfill.get(lateKey)!.finished_at!.getTime());
    expect(await copiedCards(storage)).toContain('late-project-card');

    // A project created after the run leaves the entry unfinished until a run reaches it.
    const after = await insertTestProject(storage.ops, 'org-c');
    const summary = await summarizeMigrations(storage, testMigrations());
    expect(summary.complete).toBe(false);
    expect(summary.entries.find(entry => entry.id === '0002_test_backfill')).toMatchObject({
      status: 'pending',
      scopes: { done: seed.projects.length + 1, pending: 1 },
    });
    expect((await scopeRows(storage, '0002_test_backfill')).has(projectScopeKey('org-c', after))).toBe(false);
  });

  it('gives a project created while a global entry runs the entries before it, then finishes the global entry', async () => {
    const storage = await store();
    const seed = await seedTestStore(storage);
    let created: string | undefined;

    const report = await apply(storage, {
      async beforeGlobalBatch(ctx) {
        if (created) return;
        created = await insertTestProject(ctx.ops, 'org-c');
        await insertTestCard(ctx.ops, {
          id: 'global-run-card',
          org_id: 'org-c',
          project_id: created,
          metadata: { setting: 'global-run' },
        });
      },
    });

    expect(report).toMatchObject({ outcome: 'finished', complete: true });
    const lateKey = projectScopeKey('org-c', created!);
    const backfill = (await scopeRows(storage, '0002_test_backfill')).get(lateKey)!;
    expect(backfill.status).toBe('done');
    const global = (await scopeRows(storage, '0003_test_global')).get(GLOBAL_SCOPE_KEY)!;
    expect(global).toMatchObject({ status: 'done', error: null });
    expect(global.finished_at!.getTime()).toBeGreaterThanOrEqual(backfill.finished_at!.getTime());
    expect(await copiedCards(storage)).toEqual([...expectedCards(seed), 'global-run-card'].sort());
  });

  it('leaves a global entry unfinished while a project created during it cannot finish the entries before it', async () => {
    const storage = await store();
    await seedTestStore(storage);
    let created: string | undefined;

    const report = await apply(storage, {
      async beforeGlobalBatch(ctx) {
        if (created) return;
        created = await insertTestProject(ctx.ops, 'org-c');
        await insertTestCard(ctx.ops, {
          id: 'stuck-card',
          org_id: 'org-c',
          project_id: created,
          metadata: { setting: 'stuck' },
        });
      },
      skipCardIds: new Set(['stuck-card']),
    });

    expect(report).toMatchObject({ outcome: 'finished', complete: false });
    expect((await scopeRows(storage, '0002_test_backfill')).get(projectScopeKey('org-c', created!))?.status).toBe(
      'failed',
    );
    expect((await scopeRows(storage, '0003_test_global')).get(GLOBAL_SCOPE_KEY)).toMatchObject({
      status: 'pending',
      error: expect.stringContaining('A project created while this ran'),
    });
    expect(report.entries.find(entry => entry.id === '0003_test_global')?.status).not.toBe('done');
  });

  it('lets one of two runners run and has the other change nothing', async () => {
    const [a, b] = await twoStores();
    const seed = await seedTestStore(a);
    const paused = deferred();
    const resume = deferred();
    let pausedOnce = false;

    const first = apply(
      a,
      {},
      {
        owner: 'runner-a',
        async afterBatch() {
          if (pausedOnce) return;
          pausedOnce = true;
          paused.resolve();
          await resume.promise;
        },
      },
    );
    try {
      await paused.promise;
      const before = await journal(a);
      const second = await apply(b, {}, { owner: 'runner-b' });
      expect(second).toMatchObject({ outcome: 'leaseHeld', leasedBy: { owner: 'runner-a' } });
      expect(await journal(a)).toEqual(before);
    } finally {
      resume.resolve();
      await first.catch(() => undefined);
    }
    expect(await first).toMatchObject({ outcome: 'finished', complete: true });
    expect(await copiedCards(a)).toEqual(expectedCards(seed));
  });

  it('lets a runner take over an expired lease and stops the old one before it writes again', async () => {
    const [a, b] = await twoStores();
    const seed = await seedTestStore(a);
    const paused = deferred();
    const resume = deferred();
    let batches = 0;

    const stale = apply(
      a,
      {},
      {
        owner: 'runner-a',
        leaseTtlMs: 200,
        async afterBatch() {
          batches++;
          if (batches > 1) return;
          paused.resolve();
          await resume.promise;
        },
      },
    );
    let afterTakeover: unknown;
    let settingsAfterTakeover: unknown;
    try {
      await paused.promise;
      await new Promise(resolve => setTimeout(resolve, 300));

      expect(await apply(b, {}, { owner: 'runner-b' })).toMatchObject({ outcome: 'finished', complete: true });
      afterTakeover = await journal(b);
      settingsAfterTakeover = await readSettings(b);
    } finally {
      resume.resolve();
      await stale.catch(() => undefined);
    }
    expect(await stale).toMatchObject({ outcome: 'leaseLost', complete: true });
    expect(batches).toBe(1);
    expect(await journal(b)).toEqual(afterTakeover);
    expect(await readSettings(b)).toEqual(settingsAfterTakeover);
    expect(await copiedCards(b)).toEqual(expectedCards(seed));
  });

  it('stops at a batch boundary when cancelled and resumes from the committed cursor', async () => {
    const storage = await store();
    const seed = await seedTestStore(storage);
    const controller = new AbortController();
    let stoppedIn: string | undefined;

    const cancelled = await apply(
      storage,
      {},
      {
        signal: controller.signal,
        async afterBatch({ scopeKey }) {
          stoppedIn ??= scopeKey;
          controller.abort();
        },
      },
    );

    expect(cancelled).toMatchObject({ outcome: 'aborted', complete: false });
    const row = (await scopeRows(storage, '0002_test_backfill')).get(stoppedIn!)!;
    expect(row).toMatchObject({ status: 'running', attempts: 1 });
    expect(row.cursor).not.toBeNull();
    const copiedBefore = await copiedCards(storage);
    expect(copiedBefore.length).toBeGreaterThan(0);
    expect(copiedBefore.length).toBeLessThanOrEqual(2);

    const resumedFrom: unknown[] = [];
    const resumed = await apply(storage, {
      async beforeBackfillBatch(ctx) {
        if (
          ctx.target.scope === 'project' &&
          projectScopeKey(ctx.target.orgId, ctx.target.factoryProjectId) === stoppedIn
        ) {
          resumedFrom.push(ctx.cursor);
        }
      },
    });

    expect(resumed).toMatchObject({ outcome: 'finished', complete: true });
    expect(resumedFrom[0]).toEqual(row.cursor);
    expect((await scopeRows(storage, '0002_test_backfill')).get(stoppedIn!)).toMatchObject({
      status: 'done',
      attempts: 2,
    });
    expect(await copiedCards(storage)).toEqual(expectedCards(seed));
  });

  it('blocks a migration whose collection is missing instead of creating it', async () => {
    const storage = await store();
    const seed = await seedTestStore(storage);
    const absent = { name: 'migration_test_absent', columns: { id: { type: 'text' as const, primaryKey: true } } };
    const migrations = testMigrations().map(migration =>
      migration.id === '0002_test_backfill' && migration.kind === 'data'
        ? { ...migration, uses: [...migration.uses, absent] }
        : migration,
    );

    const report = await runMigrations({ storage, migrations, mode: 'apply', owner: 'runner-a' });

    expect(report.complete).toBe(false);
    const backfill = await scopeRows(storage, '0002_test_backfill');
    for (const project of seed.projects) {
      expect(backfill.get(keyOf(project))).toMatchObject({
        status: 'blocked',
        error: 'Missing collections: migration_test_absent.',
      });
    }
    expect(await storage.collectionExists!('migration_test_absent')).toBe(false);
    expect((await scopeRows(storage, '0003_test_global')).size).toBe(0);
  });

  it('blocks a migration whose used table differs from its declared shape instead of altering it', async () => {
    const storage = await store();
    const seed = await seedTestStore(storage);
    // A column the descriptor's copy of the table does not declare, as a newer release might add.
    await sql(storage, `ALTER TABLE "migration_test_cards" ADD COLUMN "legacy_flag" TEXT NOT NULL DEFAULT 'x'`);
    const legacyFlagNotNull = async () => (await liveColumns(storage, 'migration_test_cards')).get('legacy_flag');
    expect(await legacyFlagNotNull()).toBe(true);

    const report = await apply(storage);

    expect(report.complete).toBe(false);
    const backfill = await scopeRows(storage, '0002_test_backfill');
    for (const project of seed.projects) {
      expect(backfill.get(keyOf(project))).toMatchObject({ status: 'blocked' });
      expect(backfill.get(keyOf(project))!.error).toContain('undeclared column legacy_flag is NOT NULL');
    }
    expect(await legacyFlagNotNull()).toBe(true);
    expect(await copiedCards(storage)).toEqual([]);
    expect((await scopeRows(storage, '0003_test_global')).size).toBe(0);
  });

  it('adds columns and indexes a used table is missing, as the release that declares them would', async () => {
    const storage = await store();
    const seed = await seedTestStore(storage);
    const widened = {
      ...TEST_CARDS_SCHEMA,
      columns: { ...TEST_CARDS_SCHEMA.columns, priority: { type: 'text' as const, nullable: true } },
      indexes: [{ name: 'migration_test_cards_priority_idx', columns: ['priority'] }],
    };
    const migrations = testMigrations().map(migration =>
      migration.id === '0002_test_backfill' && migration.kind === 'data'
        ? { ...migration, uses: migration.uses.map(used => (used.name === widened.name ? widened : used)) }
        : migration,
    );
    expect((await liveColumns(storage, 'migration_test_cards')).has('priority')).toBe(false);

    const report = await runMigrations({ storage, migrations, mode: 'apply', owner: 'runner-a' });

    expect(report).toMatchObject({ outcome: 'finished', complete: true });
    expect((await liveColumns(storage, 'migration_test_cards')).get('priority')).toBe(false);
    expect(await liveIndexes(storage, 'migration_test_cards')).toContain('migration_test_cards_priority_idx');
    const backfill = await scopeRows(storage, '0002_test_backfill');
    for (const project of seed.projects) expect(backfill.get(keyOf(project))).toMatchObject({ status: 'done' });
    expect(await copiedCards(storage)).toEqual(expectedCards(seed));
  });

  it('accepts a used table whose declared index name is longer than Postgres keeps', async () => {
    const storage = await store();
    const seed = await seedTestStore(storage);
    const longName = `migration_test_cards_${'status_'.repeat(8)}idx`;
    expect(longName.length).toBeGreaterThan(63);
    const widened = { ...TEST_CARDS_SCHEMA, indexes: [{ name: longName, columns: ['status'] }] };
    await storage.ensureCollections([widened]);
    const migrations = testMigrations().map(migration =>
      migration.id === '0002_test_backfill' && migration.kind === 'data'
        ? { ...migration, uses: migration.uses.map(used => (used.name === widened.name ? widened : used)) }
        : migration,
    );

    const report = await runMigrations({ storage, migrations, mode: 'apply', owner: 'runner-a' });

    expect(report).toMatchObject({ outcome: 'finished', complete: true });
    expect(await copiedCards(storage)).toEqual(expectedCards(seed));
  });

  it('blocks a migration that declares two indexes Postgres would store under one name', async () => {
    const storage = await store();
    await seedTestStore(storage);
    const prefix = `migration_test_cards_${'status_'.repeat(7)}`;
    const first = `${prefix}open_idx`;
    const second = `${prefix}closed_idx`;
    const widened = {
      ...TEST_CARDS_SCHEMA,
      indexes: [
        { name: first, columns: ['status'] },
        { name: second, columns: ['org_id', 'status'] },
      ],
    };
    expect(prefix.length).toBeGreaterThanOrEqual(63);
    const migrations = testMigrations().map(migration =>
      migration.id === '0002_test_backfill' && migration.kind === 'data'
        ? { ...migration, uses: migration.uses.map(used => (used.name === widened.name ? widened : used)) }
        : migration,
    );

    const report = await runMigrations({ storage, migrations, mode: 'apply', owner: 'runner-a' });

    if (storage.authDatabase!().dialect === 'postgres') {
      expect(report).toMatchObject({ outcome: 'finished', complete: false });
      for (const row of (await scopeRows(storage, '0002_test_backfill')).values()) {
        expect(row).toMatchObject({ status: 'blocked' });
        expect(row.error).toContain(`indexes ${first} and ${second} share the stored name`);
      }
      expect(await copiedCards(storage)).toEqual([]);
    } else {
      // LibSQL keeps full names, so both indexes exist.
      expect(report).toMatchObject({ outcome: 'finished', complete: true });
    }
  });

  it('blocks a migration whose declared index exists under its name with a different shape', async () => {
    const storage = await store();
    await seedTestStore(storage);
    await sql(storage, `CREATE INDEX "migration_test_cards_priority_idx" ON "migration_test_cards" ("status")`);
    const widened = {
      ...TEST_CARDS_SCHEMA,
      indexes: [{ name: 'migration_test_cards_priority_idx', columns: ['org_id', 'status'] }],
    };
    const migrations = testMigrations().map(migration =>
      migration.id === '0002_test_backfill' && migration.kind === 'data'
        ? { ...migration, uses: migration.uses.map(used => (used.name === widened.name ? widened : used)) }
        : migration,
    );

    const report = await runMigrations({ storage, migrations, mode: 'apply', owner: 'runner-a' });

    expect(report).toMatchObject({ outcome: 'finished', complete: false });
    for (const row of (await scopeRows(storage, '0002_test_backfill')).values()) {
      expect(row).toMatchObject({ status: 'blocked' });
      expect(row.error).toContain('index migration_test_cards_priority_idx differs from its declaration');
    }
    expect(await copiedCards(storage)).toEqual([]);
  });

  it('refuses to apply over a journal whose shape drifted, and leaves it unaltered', async () => {
    const storage = await store();
    await seedTestStore(storage);
    await bootstrapJournal(storage);
    await sql(storage, `ALTER TABLE "factory_migrations" ADD COLUMN "legacy_flag" TEXT NOT NULL DEFAULT 'x'`);

    await expect(apply(storage)).rejects.toThrow('undeclared column legacy_flag is NOT NULL');
    expect((await liveColumns(storage, 'factory_migrations')).get('legacy_flag')).toBe(true);
  });

  it('lists projects without altering the projects table, even where a newer release added to it', async () => {
    const storage = await store();
    const seed = await seedTestStore(storage);
    await sql(storage, `ALTER TABLE "factory_projects" ADD COLUMN "legacy_flag" TEXT NOT NULL DEFAULT 'x'`);
    const before = await liveColumns(storage, 'factory_projects');

    const report = await apply(storage);

    expect(report).toMatchObject({ outcome: 'finished', complete: true });
    expect(await liveColumns(storage, 'factory_projects')).toEqual(before);
    expect(before.get('legacy_flag')).toBe(true);
    const backfill = await scopeRows(storage, '0002_test_backfill');
    for (const project of seed.projects) expect(backfill.get(keyOf(project))).toMatchObject({ status: 'done' });
  });

  it('marks a scope failed when its residual check throws, and lets other projects finish', async () => {
    const storage = await store();
    const seed = await seedTestStore(storage);
    const broken = seed.projects[1]!;
    const migrations = testMigrations().map(migration =>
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

    const report = await runMigrations({ storage, migrations, mode: 'apply', owner: 'runner-a' });

    expect(report).toMatchObject({ outcome: 'finished', complete: false });
    const backfill = await scopeRows(storage, '0002_test_backfill');
    for (const project of seed.projects) {
      expect(backfill.get(keyOf(project))).toMatchObject(
        project === broken ? { status: 'failed', error: 'Residual query failed.' } : { status: 'done' },
      );
    }
    expect((await scopeRows(storage, '0003_test_global')).size).toBe(0);
    const control = await storage.ops.findOne<MigrationScopeRow>(FACTORY_MIGRATIONS_SCHEMA.name, {
      migration_id: CONTROL_MIGRATION_ID,
    });
    expect(control?.lease_owner).toBeNull();
  });

  it('runs only the filtered project, reports partial, and never crosses a global entry', async () => {
    const storage = await store();
    const seed = await seedTestStore(storage);
    const target = seed.projects[2]!;

    const fresh = await apply(storage, {}, { projectFilter: target });
    expect(fresh).toMatchObject({ outcome: 'finished', partial: true, complete: false });
    expect((await journal(storage)).filter(row => row.migration_id !== CONTROL_MIGRATION_ID)).toEqual([]);

    await insertTestCard(storage.ops, {
      id: 'p2-poison',
      org_id: target.orgId,
      project_id: target.factoryProjectId,
      metadata: { setting: 'p2-poison', poison: true },
    });
    await apply(storage);
    await storage.ops.updateMany(TEST_CARDS_SCHEMA.name, { id: 'p2-poison' }, { metadata: { setting: 'p2-poison' } });

    const filtered = await apply(storage, {}, { projectFilter: target });

    expect(filtered).toMatchObject({ outcome: 'finished', partial: true, complete: false });
    expect(filtered.entries.find(entry => entry.id === '0002_test_backfill')?.scopes).toMatchObject({ done: 1 });
    expect((await scopeRows(storage, '0002_test_backfill')).get(keyOf(target))?.status).toBe('done');
    expect((await scopeRows(storage, '0003_test_global')).size).toBe(0);
    expect(await barrierMarker(storage)).toBeNull();
  });
});
