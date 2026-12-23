import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import type { FactoryStorage } from '@mastra/core/storage';

import type { BoardRegistry } from '../boards/registry.js';
import type { ProjectScope } from './inventory.js';
import { FACTORY_MIGRATIONS } from './registry.js';
import type { MigrationMode, MigrationRunReport } from './report.js';
import { runMigrations } from './runner.js';

export interface MigrateFactoryStorageOptions {
  storage: FactoryStorage;
  /** `apply` (the default) runs pending migrations. `status` and `dry-run` only read the store. */
  mode?: MigrationMode;
  /** Stops an apply at the next batch boundary. The next apply resumes where it stopped. */
  signal?: AbortSignal;
  /** Runs project migrations for this one project only. Such a run never completes the store. */
  projectFilter?: ProjectScope;
}

/** Names one migration run in the store lease: host, process, and a suffix unique to the run. */
export function migrationOwner(): string {
  return `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
}

/** Runs, or reports on, Factory's shipped storage migrations against one store. */
export function migrateFactoryStorage(options: MigrateFactoryStorageOptions): Promise<MigrationRunReport> {
  return runFactoryMigrations(options);
}

/** {@link migrateFactoryStorage} with the code boards of a configured `MastraFactory`. */
export function runFactoryMigrations(
  options: MigrateFactoryStorageOptions & { boards?: BoardRegistry },
): Promise<MigrationRunReport> {
  return runMigrations({
    storage: options.storage,
    migrations: FACTORY_MIGRATIONS,
    mode: options.mode ?? 'apply',
    owner: migrationOwner(),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.projectFilter ? { projectFilter: options.projectFilter } : {}),
    ...(options.boards ? { boards: options.boards } : {}),
  });
}
