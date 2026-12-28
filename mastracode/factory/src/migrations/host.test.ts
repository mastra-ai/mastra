import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FactoryStorage } from '@mastra/core/storage';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { MastraFactory } from '../factory.js';
import { IntakeStorage } from '../storage/domains/intake/base.js';
import { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import { WorkItemsStorage } from '../storage/domains/work-items/base.js';
import { isolatedPostgresSchemaForTests } from '../storage/test-utils.js';
import { FACTORY_MIGRATIONS_SCHEMA } from './journal.js';
import { FACTORY_MIGRATIONS } from './registry.js';

const usePostgres = process.env.FACTORY_TEST_STORAGE_BACKEND === 'postgres';

/** A fresh connection with nothing registered, the way a host's migrate script starts. */
async function freshStorage(): Promise<FactoryStorage> {
  let storage: FactoryStorage;
  if (usePostgres) {
    const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;
    if (!postgresUrl) throw new Error('FACTORY_TEST_POSTGRES_URL is required for the Postgres test backend.');
    const { PgFactoryStorage } = await import('@mastra/pg');
    storage = new PgFactoryStorage({
      id: 'host-test',
      connectionString: await isolatedPostgresSchemaForTests(postgresUrl),
    });
  } else {
    const directory = await mkdtemp(join(tmpdir(), 'factory-migrations-host-'));
    onTestFinished(() => rm(directory, { recursive: true, force: true }));
    storage = new LibSQLFactoryStorage({ id: 'host-test', url: `file:${join(directory, 'factory.db')}` });
  }
  onTestFinished(() => storage.close());
  return storage;
}

/** Every column of every table, with its type, nullability, and default. */
async function catalog(storage: FactoryStorage): Promise<unknown[]> {
  const database = storage.authDatabase!();
  if (database.dialect === 'postgres') {
    const pool = database.pool as { query(sql: string): Promise<{ rows: unknown[] }> };
    const { rows } = await pool.query(
      `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = current_schema() ORDER BY table_name, column_name`,
    );
    return rows;
  }
  const client = (database as { client: { execute(sql: string): Promise<{ rows: object[] }> } }).client;
  const { rows } = await client.execute(
    `SELECT m.name AS table_name, p.name AS column_name, p.type, p."notnull", p.dflt_value
     FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table' ORDER BY m.name, p.name`,
  );
  return rows.map(row => ({ ...row }));
}

async function tableNames(storage: FactoryStorage): Promise<string[]> {
  return [...new Set((await catalog(storage)).map(row => (row as { table_name: string }).table_name))];
}

afterEach(() => vi.restoreAllMocks());

describe('MastraFactory.migrate()', () => {
  it('touches only the configured storage: no prepare, no storage or domain init, no server or timers', async () => {
    const storage = await freshStorage();
    const prepare = vi.spyOn(MastraFactory.prototype, 'prepare');
    const finalize = vi.spyOn(MastraFactory.prototype, 'finalize');
    const storageInit = vi.spyOn(storage, 'init');
    const domainInits = [IntakeStorage, FactoryProjectsStorage, WorkItemsStorage].map(domain =>
      vi.spyOn(domain.prototype, 'init'),
    );
    const setInterval = vi.spyOn(globalThis, 'setInterval');
    const servers = () => process.getActiveResourcesInfo().filter(resource => resource === 'TCPServerWrap').length;
    const serversBefore = servers();

    const factory = new MastraFactory({ storage });
    const report = await factory.migrate();

    // A fresh store has no projects, so every shipped project migration is done with nothing to do.
    expect(report).toMatchObject({
      mode: 'apply',
      outcome: 'finished',
      complete: true,
      partial: false,
      entries: FACTORY_MIGRATIONS.map(({ id }) => ({ id, status: 'done', errors: [] })),
    });
    expect(report.owner).toMatch(/^.+:\d+:[0-9a-f]{8}$/);
    expect(prepare).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();
    expect(storageInit).not.toHaveBeenCalled();
    for (const init of domainInits) expect(init).not.toHaveBeenCalled();
    expect(storage.domainNames()).toEqual([]);
    expect(setInterval).not.toHaveBeenCalled();
    expect(servers()).toBe(serversBefore);
    // Apply bootstraps the journal, even with no migrations registered.
    expect(await tableNames(storage)).toContain(FACTORY_MIGRATIONS_SCHEMA.name);
  });

  it('names a different owner for each run', async () => {
    const storage = await freshStorage();
    const factory = new MastraFactory({ storage });
    const [first, second] = [await factory.migrate(), await factory.migrate()];
    expect(first.owner).not.toBe(second.owner);
  });

  it.each(['status', 'dry-run'] as const)('leaves a fresh store unchanged on %s', async mode => {
    const storage = await freshStorage();
    const before = await catalog(storage);
    const factory = new MastraFactory({ storage });

    const report = await factory.migrate({ mode });

    expect(report).toMatchObject({
      mode,
      outcome: 'inspected',
      journal: 'missing',
      complete: false,
      entries: FACTORY_MIGRATIONS.map(({ id }) => ({ id, status: 'pending', note: 'journal not bootstrapped' })),
    });
    expect(await catalog(storage)).toEqual(before);
    expect(await tableNames(storage)).not.toContain(FACTORY_MIGRATIONS_SCHEMA.name);
    expect(storage.domainNames()).toEqual([]);
  });
});
