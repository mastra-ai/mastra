import type { FactoryStorage } from '@mastra/core/storage';

import { createBoardRegistry } from '../boards/registry.js';
import type { BoardRegistry } from '../boards/registry.js';
import { checkCollection, describeCheck, registerIfUnchanged } from './catalog.js';
import type { FactoryMigration, FactoryMigrationTarget } from './define.js';
import { listProjectScopes } from './inventory.js';
import type { ProjectScope } from './inventory.js';
import {
  boundError,
  FACTORY_MIGRATIONS_SCHEMA,
  GLOBAL_SCOPE_KEY,
  projectScopeKey,
  readLease,
  readScopeRows,
} from './journal.js';
import type { MigrationScopeRow } from './journal.js';
import { filterProjects, summarize } from './report.js';
import type { MigrationEntryReport, MigrationMissingCollection, MigrationRunReport } from './report.js';

export interface InspectMigrationsOptions {
  storage: FactoryStorage;
  migrations: readonly FactoryMigration[];
  mode: 'status' | 'dry-run';
  owner: string;
  projectFilter?: ProjectScope;
  now?: () => Date;
  /** The code boards migrations see; Factory's own when omitted. */
  boards?: BoardRegistry;
}

const NOT_BOOTSTRAPPED = 'journal not bootstrapped';

/**
 * Reports where each migration stands without changing the store: no journal bootstrap, no lease,
 * no writes, and no table registered unless its live shape already matches, so registering runs
 * no DDL that changes anything. A dry-run also counts what each unfinished scope would change.
 */
export async function inspectMigrations(options: InspectMigrationsOptions): Promise<MigrationRunReport> {
  const { storage, migrations, mode, owner, projectFilter } = options;
  const partial = projectFilter !== undefined;
  const base = { mode, owner, partial };
  const notInspectable = (error: string): MigrationRunReport => ({
    ...base,
    outcome: 'notInspectable',
    error,
    entries: [],
    complete: false,
  });
  if (!storage.collectionExists) {
    return notInspectable(
      'This storage backend cannot report which tables exist, so it cannot be inspected read-only.',
    );
  }

  let projects: ProjectScope[] = [];
  let rows: MigrationScopeRow[] = [];
  let leasedBy: MigrationRunReport['leasedBy'];
  let journal: 'bootstrapped' | 'missing';
  try {
    const journalCheck = await registerIfUnchanged(storage, FACTORY_MIGRATIONS_SCHEMA);
    if (journalCheck.state !== 'ready' && journalCheck.state !== 'missing') {
      return notInspectable(
        `The journal cannot be read without changing it: ${describeCheck(FACTORY_MIGRATIONS_SCHEMA.name, journalCheck)}.`,
      );
    }
    journal = journalCheck.state === 'ready' ? 'bootstrapped' : 'missing';
    // Only project entries need the inventory; skipping it keeps a boot report off every project row.
    // Without a journal every entry is pending, so a status report needs no projects either.
    const needsProjects = journal === 'bootstrapped' || mode === 'dry-run';
    if (needsProjects && migrations.some(migration => migration.scope === 'project')) {
      projects = await listProjectScopes(storage);
    }
    if (journal === 'bootstrapped') {
      rows = await readScopeRows(
        storage.ops,
        migrations.map(migration => migration.id),
      );
      const lease = await readLease(storage.ops, (options.now ?? (() => new Date()))());
      if (lease) leasedBy = { owner: lease.owner, expiresAt: lease.expiresAt };
    }
  } catch (error) {
    return notInspectable(error instanceof Error ? error.message : String(error));
  }

  const summary = summarize(migrations, projects, rows, projectFilter);
  if (journal === 'missing') {
    // Nothing has run on this store, so no entry is done, even a project entry with no projects yet.
    for (const entry of summary.entries) {
      entry.status = 'pending';
      entry.note = NOT_BOOTSTRAPPED;
    }
    summary.complete = summary.entries.length === 0;
  }
  if (mode === 'dry-run') {
    const scoped = filterProjects(projects, projectFilter);
    for (const [index, entry] of summary.entries.entries()) {
      if (entry.status === 'done') continue;
      await planEntry(storage, migrations, index, entry, scoped, rows, options.boards ?? createBoardRegistry());
    }
  }
  return { ...base, outcome: 'inspected', journal, ...(leasedBy ? { leasedBy } : {}), ...summary };
}

/** Fills a dry-run entry's missing collections and, when it can run, its residual estimate. */
async function planEntry(
  storage: FactoryStorage,
  migrations: readonly FactoryMigration[],
  index: number,
  entry: MigrationEntryReport,
  projects: readonly ProjectScope[],
  rows: readonly MigrationScopeRow[],
  boards: BoardRegistry,
): Promise<void> {
  const migration = migrations[index]!;
  const collections = migration.kind === 'schema' ? migration.collections : migration.uses;
  const missing: MigrationMissingCollection[] = [];
  for (const collection of collections) {
    const check = await checkCollection(storage, collection);
    if (check.state === 'ready') continue;
    const createdBy =
      migration.kind === 'schema'
        ? migration.id
        : migrations
            .slice(0, index)
            .find(
              earlier =>
                earlier.kind === 'schema' && earlier.collections.some(declared => declared.name === collection.name),
            )?.id;
    missing.push({
      collection: collection.name,
      reason: describeCheck(collection.name, check),
      ...(createdBy ? { createdBy } : {}),
    });
  }
  if (missing.length > 0) entry.missing = missing;
  if (migration.kind === 'schema' || missing.length > 0) return;

  // Every collection matches its declared shape, so registering it runs no DDL that changes anything.
  await storage.ensureCollections([...migration.uses]);
  const done = new Set(
    rows.filter(row => row.migration_id === migration.id && row.status === 'done').map(row => row.scope_key),
  );
  const targets: { scopeKey: string; target: FactoryMigrationTarget }[] =
    migration.scope === 'global'
      ? [{ scopeKey: GLOBAL_SCOPE_KEY, target: { scope: 'global' } }]
      : projects.map(project => ({
          scopeKey: projectScopeKey(project.orgId, project.factoryProjectId),
          target: { scope: 'project', orgId: project.orgId, factoryProjectId: project.factoryProjectId },
        }));
  const byScope: Record<string, number> = {};
  let total = 0;
  for (const { scopeKey, target } of targets) {
    if (done.has(scopeKey)) continue;
    try {
      const left = await migration.residual({ ops: storage.ops, target, storage, boards, warn: () => {} });
      byScope[scopeKey] = left;
      total += left;
    } catch (error) {
      entry.errors.push({ scopeKey, error: boundError(error instanceof Error ? error.message : String(error)) });
    }
  }
  entry.estimate = { rows: total, byScope };
}
