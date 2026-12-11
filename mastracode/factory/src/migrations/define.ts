import type { CollectionSchema, FactoryStorage, FactoryStorageOps } from '@mastra/core/storage';

import type { BoardRegistry } from '../boards/registry.js';

export type FactoryMigrationKind = 'schema' | 'data';
export type FactoryMigrationScope = 'global' | 'project';

/** The only rollout stage this release runs: additive work the previous release ignores. */
export interface FactoryMigrationRollout {
  stage: 'expand';
}

/** Where a migration is running: the whole store, or one Factory project. */
export type FactoryMigrationTarget =
  | { scope: 'global' }
  | { scope: 'project'; orgId: string; factoryProjectId: string };

/** Keyset position a data migration resumes from. Stored as JSON in the journal. */
export type FactoryMigrationCursor = Record<string, string | number | boolean | null>;

export interface FactoryMigrationContext {
  /** Transaction-bound ops. Every write a batch makes goes through these. */
  ops: FactoryStorageOps;
  target: FactoryMigrationTarget;
  /** Where the previous committed batch stopped; `undefined` on the first batch. */
  cursor: FactoryMigrationCursor | undefined;
  /** The store, only to look up what `prepare` recorded for it. Reads and writes go through `ops`. */
  storage: FactoryStorage;
  /**
   * The code boards of the Factory running the migration, under `factory.migrate()`. Undefined when
   * the run has only the store: then only Factory's built-in boards are known.
   */
  boards: BoardRegistry | undefined;
  /** Records a problem that doesn't stop the migration. The runner keeps it on the scope's journal row. */
  warn(message: string): void;
}

interface MigrationBase {
  /** `NNNN_snake_name`. Stable forever once shipped. */
  id: string;
  /** IDs of earlier migrations this one needs finished first. */
  prerequisites?: readonly string[];
  rollout: FactoryMigrationRollout;
}

/** Adds collections, columns, or indexes. Additive only, once per store. */
export interface FactorySchemaMigration extends MigrationBase {
  kind: 'schema';
  scope: 'global';
  collections: readonly CollectionSchema[];
}

/** Rewrites stored rows in bounded batches, once per store or once per project. */
export interface FactoryDataMigration extends MigrationBase {
  kind: 'data';
  scope: FactoryMigrationScope;
  /**
   * Collections the migration reads or writes. The runner registers each one before the first
   * batch, and blocks the migration while one is missing from the store instead of creating it.
   */
  uses: readonly CollectionSchema[];
  /**
   * Runs once per run before the first batch, outside any transaction, after `uses` are registered:
   * registers collections the migration reads only where the store has them.
   */
  prepare?(storage: FactoryStorage): Promise<void>;
  /** Does one bounded batch and returns where the next starts, or `null` when the scan is done. */
  batch(ctx: FactoryMigrationContext): Promise<FactoryMigrationCursor | null>;
  /**
   * Rows in this target that still need the migration. The runner records done only at zero, and a
   * dry-run reports it as the estimate. It must only read: a dry-run calls it outside any transaction.
   */
  residual(ctx: Omit<FactoryMigrationContext, 'cursor'>): Promise<number>;
  /** What `residual` counts, for the dry-run estimate: rows (the default), or projects still due. */
  estimates?: MigrationEstimateUnit;
}

export type MigrationEstimateUnit = 'rows' | 'projects';

export type FactoryMigration = FactorySchemaMigration | FactoryDataMigration;

/**
 * Thrown by a batch that can't run yet: a background backfill hasn't finished, or the run lacks
 * something only another entry point has. The runner records the scope `blocked` with the message
 * and doesn't retry it this run.
 */
export class MigrationBlocked extends Error {
  override name = 'MigrationBlocked';
}

export const MIGRATION_ID_PATTERN = /^\d{4}_[a-z0-9_]+$/;

/** Declares one numbered migration. Rejects shapes the runner cannot run safely. */
export function defineMigration<M extends FactoryMigration>(migration: M): M {
  if (!MIGRATION_ID_PATTERN.test(migration.id)) {
    throw new Error(`Migration id "${migration.id}" must look like 0001_snake_name.`);
  }
  if (migration.rollout?.stage !== 'expand') {
    throw new Error(`Migration "${migration.id}" must declare rollout stage "expand".`);
  }
  if (migration.kind === 'schema') {
    // Types forbid this, but descriptors may come from untyped code.
    if ((migration.scope as FactoryMigrationScope) !== 'global') {
      throw new Error(`Schema migration "${migration.id}" must be global: project schema changes are not supported.`);
    }
    if (migration.collections.length === 0) {
      throw new Error(`Schema migration "${migration.id}" declares no collections.`);
    }
  }
  return migration;
}

/** The numeric order of a migration id. */
export function migrationNumber(id: string): number {
  return Number.parseInt(id.slice(0, 4), 10);
}
