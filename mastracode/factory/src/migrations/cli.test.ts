import type { FactoryStorage } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';
import { createSharedFactoryDatabaseForTests } from '../storage/test-utils.js';
import { insertTestCard, readSettings, seedTestStore, testMigrations } from './__tests__/test-fixtures.js';
import type { TestSeed } from './__tests__/test-fixtures.js';
import { runFactoryMigrateCommand } from './cli.js';
import type { FactoryMigrateTarget } from './cli.js';
import type { FactoryMigration } from './define.js';
import { bootstrapJournal, claimLease, FACTORY_MIGRATIONS_SCHEMA } from './journal.js';
import type { MigrationRunReport } from './report.js';
import { runMigrations } from './runner.js';

const SECRET_URL = 'postgres://factory:hunter2@db.internal:5432/factory';

async function seededStore(): Promise<{ storage: FactoryStorage; seed: TestSeed }> {
  const database = await createSharedFactoryDatabaseForTests();
  const { storage } = await database.connect('cli');
  return { storage, seed: await seedTestStore(storage) };
}

/** A Factory stand-in that runs the test descriptors through the real runner on a real store. */
function target(storage: FactoryStorage, migrations: readonly FactoryMigration[] = testMigrations()) {
  const calls: Parameters<FactoryMigrateTarget['migrate']>[0][] = [];
  const factory: FactoryMigrateTarget = {
    migrate: options => {
      calls.push(options);
      return runMigrations({ storage, migrations, owner: 'cli-test', ...options, mode: options?.mode ?? 'apply' });
    },
  };
  return { factory, calls };
}

async function run(factory: FactoryMigrateTarget, argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runFactoryMigrateCommand({
    factory,
    argv,
    stdout: line => stdout.push(line),
    stderr: line => stderr.push(line),
  });
  return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
}

describe('runFactoryMigrateCommand', () => {
  it('applies with no flags and exits 0 once the store is up to date', async () => {
    const { storage, seed } = await seededStore();
    const { factory, calls } = target(storage);

    const result = await run(factory, []);

    expect(result.code).toBe(0);
    expect(calls).toEqual([{ mode: 'apply' }]);
    expect(result.stdout).toContain('Factory migrations (apply): finished');
    expect(result.stdout).toContain('0002_test_backfill  done (done 3)');
    expect(result.stdout).toContain('Store is up to date.');
    expect((await readSettings(storage)).map(row => row.card_id).sort()).toEqual(
      [...seed.expected.values()].flat().sort(),
    );
  });

  it('reports with --status and --dry-run, exits 0, and writes nothing', async () => {
    const { storage } = await seededStore();
    const { factory, calls } = target(storage);

    const status = await run(factory, ['--status']);
    const dryRun = await run(factory, ['--dry-run']);

    expect(calls).toEqual([{ mode: 'status' }, { mode: 'dry-run' }]);
    expect([status.code, dryRun.code]).toEqual([0, 0]);
    expect(status.stdout).toContain('0001_test_schema  pending (pending 1) - journal not bootstrapped');
    expect(dryRun.stdout).toContain('needs migration_test_settings: ');
    expect(dryRun.stdout).toContain('(created by 0001_test_schema)');
    expect(await storage.collectionExists!(FACTORY_MIGRATIONS_SCHEMA.name)).toBe(false);
  });

  it('names what each dry-run estimate counts', async () => {
    const { storage } = await seededStore();
    const migrations = testMigrations();
    await runMigrations({ storage, migrations: migrations.slice(0, 1), mode: 'apply', owner: 'cli-test' });
    const perProject = migrations.map(migration =>
      migration.kind === 'data' && migration.scope === 'project'
        ? { ...migration, estimates: 'projects' as const }
        : migration,
    );

    const rows = await run(target(storage, migrations).factory, ['--dry-run']);
    const projects = await run(target(storage, perProject).factory, ['--dry-run']);

    expect(rows.stdout).toMatch(/^ {2}0002_test_backfill .*\n {4}about \d+ rows left to change$/m);
    expect(projects.stdout).toMatch(/^ {2}0002_test_backfill .*\n {4}about \d+ projects left to change$/m);
  });

  it('prints the full report as JSON with --json', async () => {
    const { storage } = await seededStore();
    const { factory } = target(storage);

    const result = await run(factory, ['--dry-run', '--json']);

    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as MigrationRunReport;
    expect(report).toMatchObject({ mode: 'dry-run', outcome: 'inspected', journal: 'missing' });
    expect(report.entries.map(entry => entry.id)).toEqual([
      '0001_test_schema',
      '0002_test_backfill',
      '0003_test_global',
    ]);
  });

  it('exits 1 when a migration fails', async () => {
    const { storage, seed } = await seededStore();
    const broken = seed.projects[0]!;
    await insertTestCard(storage.ops, {
      id: 'p0-poison',
      org_id: broken.orgId,
      project_id: broken.factoryProjectId,
      metadata: { setting: 'p0-poison', poison: true },
    });

    const result = await run(target(storage).factory, []);

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('Card p0-poison cannot be copied.');
    expect(result.stdout).toContain('Store is not up to date.');
  });

  it('exits 2 when an entry is blocked', async () => {
    const { storage } = await seededStore();
    const absent = { name: 'migration_test_absent', columns: { id: { type: 'text' as const, primaryKey: true } } };
    const migrations = testMigrations().map(migration =>
      migration.id === '0002_test_backfill' && migration.kind === 'data'
        ? { ...migration, uses: [...migration.uses, absent] }
        : migration,
    );

    const result = await run(target(storage, migrations).factory, []);

    expect(result.code).toBe(2);
    expect(result.stdout).toContain('0002_test_backfill  blocked');
  });

  it('runs one project with --project, and exits 2 because the store is not finished', async () => {
    const { storage, seed } = await seededStore();
    const project = seed.projects[1]!;
    // A filtered run never runs a global entry, so the store already has the schema entry.
    expect((await run(target(storage, testMigrations().slice(0, 1)).factory, [])).code).toBe(0);
    const { factory, calls } = target(storage);

    const result = await run(factory, ['--project', `${project.orgId}/${project.factoryProjectId}`]);

    expect(calls).toEqual([
      { mode: 'apply', projectFilter: { orgId: project.orgId, factoryProjectId: project.factoryProjectId } },
    ]);
    expect(result.code).toBe(2);
    expect(result.stdout).toContain('one project only');
    expect((await readSettings(storage)).map(row => row.card_id).sort()).toEqual(
      [...seed.expected.get(project.factoryProjectId)!].sort(),
    );
  });

  it('exits 3 and changes nothing when another run holds the lease', async () => {
    const { storage } = await seededStore();
    await bootstrapJournal(storage);
    await claimLease(storage, { owner: 'other-host:1:abcdef12', ttlMs: 60_000, now: () => new Date() });

    const result = await run(target(storage).factory, []);

    expect(result.code).toBe(3);
    expect(result.stdout).toContain('Lease held by other-host:1:abcdef12');
    expect(await readSettings(storage)).toEqual([]);
  });

  it.each([
    [['--force']],
    [['--status', '--dry-run']],
    [['--project']],
    [['--project', 'no-slash']],
    [['--project', 'org/']],
  ])('prints usage and exits 64 for %j', async argv => {
    let called = false;
    const factory: FactoryMigrateTarget = {
      migrate: () => {
        called = true;
        throw new Error('must not run');
      },
    };

    const result = await run(factory, argv);

    expect(result.code).toBe(64);
    expect(result.stderr).toContain('Usage: factory migrate');
    expect(called).toBe(false);
  });

  it('never prints a connection string, from a thrown error or a report', async () => {
    const throwing = await run({ migrate: () => Promise.reject(new Error(`connect ECONNREFUSED ${SECRET_URL}`)) }, []);
    expect(throwing.code).toBe(1);
    expect(throwing.stderr).toContain('Factory migrations failed: connect ECONNREFUSED <redacted url>');

    const report: MigrationRunReport = {
      mode: 'status',
      owner: 'host:1:abcdef12',
      outcome: 'notInspectable',
      error: `could not read ${SECRET_URL}`,
      entries: [],
      complete: false,
      partial: false,
    };
    for (const argv of [['--status'], ['--status', '--json']]) {
      const result = await run({ migrate: async () => report }, argv);
      expect(result.code).toBe(1);
      expect(`${result.stdout}\n${result.stderr}`).not.toContain('hunter2');
      expect(`${result.stdout}\n${result.stderr}`).not.toContain('db.internal');
      if (argv.includes('--json')) {
        expect(JSON.parse(result.stdout)).toMatchObject({ error: 'could not read <redacted url>' });
      }
    }
  });
});
