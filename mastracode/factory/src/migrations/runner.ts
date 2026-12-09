import type { FactoryStorage } from '@mastra/core/storage';
import type {
  FactoryDataMigration,
  FactoryMigration,
  FactoryMigrationCursor,
  FactoryMigrationKind,
  FactoryMigrationScope,
  FactoryMigrationTarget,
  FactorySchemaMigration,
} from './define.js';
import { listProjectScopes } from './inventory.js';
import type { ProjectScope } from './inventory.js';
import {
  bootstrapJournal,
  boundError,
  claimLease,
  emptyScopeRow,
  fenced,
  GLOBAL_SCOPE_KEY,
  MigrationLeaseLost,
  projectScopeKey,
  readScopeRow,
  readScopeRows,
  releaseLease,
  renewLease,
  saveScopeRow,
} from './journal.js';
import type { MigrationLease, MigrationScopeState, MigrationScopeStatus } from './journal.js';

const DEFAULT_LEASE_TTL_MS = 60_000;
const DEFAULT_BATCH_RETRIES = 2;
const DEFAULT_RESIDUAL_PASSES = 3;

export interface RunMigrationsOptions {
  storage: FactoryStorage;
  migrations: readonly FactoryMigration[];
  mode: 'apply';
  /** Names this run in the lease, so another run can say who holds it. */
  owner: string;
  /** Stops the run at the next batch boundary; the scope keeps its committed cursor. */
  signal?: AbortSignal;
  /** Runs project work for this one project only. Such a run never finishes a store-wide entry. */
  projectFilter?: ProjectScope;
  leaseTtlMs?: number;
  /** Retries of one failed batch before its scope is marked failed. */
  maxBatchRetries?: number;
  /** Full scans a scope gets while its residual stays above zero. */
  maxResidualPasses?: number;
  now?: () => Date;
  /** Called after each committed batch, outside its transaction. */
  afterBatch?: (batch: {
    migrationId: string;
    scopeKey: string;
    cursor: FactoryMigrationCursor | null;
  }) => Promise<void>;
}

export type MigrationScopeCounts = Record<MigrationScopeStatus, number>;

export interface MigrationEntryReport {
  id: string;
  kind: FactoryMigrationKind;
  scope: FactoryMigrationScope;
  status: MigrationScopeStatus;
  scopes: MigrationScopeCounts;
  /** Bounded errors per scope. They name rows by id at most, never their contents. */
  errors: { scopeKey: string; error: string }[];
}

/**
 * How the run ended. `finished` means it did all it could: entries may still be failed or blocked.
 * `leaseHeld` means another run holds the store and this one changed nothing.
 */
export type MigrationRunOutcome = 'finished' | 'leaseHeld' | 'leaseLost' | 'aborted';

export interface MigrationRunReport {
  mode: 'apply';
  owner: string;
  outcome: MigrationRunOutcome;
  leasedBy?: { owner: string; expiresAt: Date };
  entries: MigrationEntryReport[];
  /** Every entry is done for the whole store. Never true for a project-filtered run. */
  complete: boolean;
  partial: boolean;
}

type ScopeResult = 'done' | 'failed' | 'blocked' | 'aborted';

function errorText(error: unknown): string {
  return boundError(error instanceof Error ? error.message : String(error));
}

/**
 * Runs the migrations a store has not finished, in order, under the store lease. A global entry
 * waits for everything before it; a project entry runs per project once that project finished its
 * earlier entries, so one stuck project holds back the next global entry but not other projects.
 */
export async function runMigrations(options: RunMigrationsOptions): Promise<MigrationRunReport> {
  const { storage, owner } = options;
  const now = options.now ?? (() => new Date());
  const ttlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const partial = options.projectFilter !== undefined;

  await bootstrapJournal(storage);
  const claim = await claimLease(storage, { owner, ttlMs, now });
  if (!claim.claimed) {
    return {
      ...(await summarizeMigrations(storage, options.migrations, options.projectFilter)),
      mode: 'apply',
      owner,
      outcome: 'leaseHeld',
      leasedBy: { owner: claim.heldBy, expiresAt: claim.expiresAt },
      partial,
    };
  }

  const run = new MigrationRun(options, { owner, fence: claim.fence }, now, ttlMs);
  let outcome: MigrationRunOutcome;
  try {
    outcome = await run.execute();
  } catch (error) {
    if (!(error instanceof MigrationLeaseLost)) {
      await releaseLease(storage, run.lease).catch(() => false);
      throw error;
    }
    outcome = 'leaseLost';
  }
  if (outcome !== 'leaseLost') await releaseLease(storage, run.lease);
  return {
    ...(await summarizeMigrations(storage, options.migrations, options.projectFilter)),
    mode: 'apply',
    owner,
    outcome,
    partial,
  };
}

class MigrationRun {
  constructor(
    private readonly options: RunMigrationsOptions,
    readonly lease: MigrationLease,
    private readonly now: () => Date,
    private readonly ttlMs: number,
  ) {}

  private get storage(): FactoryStorage {
    return this.options.storage;
  }

  async execute(): Promise<MigrationRunOutcome> {
    const { migrations, projectFilter } = this.options;
    for (const [index, migration] of migrations.entries()) {
      const earlier = migrations.slice(0, index);
      if (migration.scope === 'global') {
        if ((await readScopeRow(this.storage.ops, migration.id, GLOBAL_SCOPE_KEY))?.status === 'done') continue;
        // A filtered run cannot tell whether every project is ready, so it stops at the barrier.
        if (projectFilter) return 'finished';
        if (!(await this.allDone(earlier))) return 'finished';
        const result =
          migration.kind === 'schema'
            ? await this.runSchema(migration)
            : await this.runData(migration, { scope: 'global' }, GLOBAL_SCOPE_KEY);
        if (result === 'aborted') return 'aborted';
        if (result !== 'done') return 'finished';
        continue;
      }

      const data = migration as FactoryDataMigration;
      // Projects created while the entry runs get it in the same run: list again until none are new.
      const seen = new Set<string>();
      for (;;) {
        const fresh = (await this.projects()).filter(
          project => !seen.has(projectScopeKey(project.orgId, project.factoryProjectId)),
        );
        if (fresh.length === 0) break;
        for (const project of fresh) {
          const scopeKey = projectScopeKey(project.orgId, project.factoryProjectId);
          seen.add(scopeKey);
          const result = await this.runProject(data, earlier, project, scopeKey);
          if (result === 'aborted') return 'aborted';
        }
      }
    }
    return 'finished';
  }

  private async projects(): Promise<ProjectScope[]> {
    const all = await listProjectScopes(this.storage);
    const filter = this.options.projectFilter;
    if (!filter) return all;
    return all.filter(
      project => project.orgId === filter.orgId && project.factoryProjectId === filter.factoryProjectId,
    );
  }

  /** Whether every listed entry is done for the store, read fresh from the journal and inventory. */
  private async allDone(entries: readonly FactoryMigration[]): Promise<boolean> {
    if (entries.length === 0) return true;
    const projectKeys = (await listProjectScopes(this.storage)).map(project =>
      projectScopeKey(project.orgId, project.factoryProjectId),
    );
    const rows = await readScopeRows(
      this.storage.ops,
      entries.map(entry => entry.id),
    );
    const done = new Set(rows.filter(row => row.status === 'done').map(row => `${row.migration_id}\n${row.scope_key}`));
    return entries.every(entry =>
      (entry.scope === 'global' ? [GLOBAL_SCOPE_KEY] : projectKeys).every(key => done.has(`${entry.id}\n${key}`)),
    );
  }

  private async runProject(
    migration: FactoryDataMigration,
    earlier: readonly FactoryMigration[],
    project: ProjectScope,
    scopeKey: string,
  ): Promise<ScopeResult> {
    const row = await readScopeRow(this.storage.ops, migration.id, scopeKey);
    if (row?.status === 'done') return 'done';
    for (const entry of earlier) {
      if (entry.scope !== 'project') continue;
      if ((await readScopeRow(this.storage.ops, entry.id, scopeKey))?.status === 'done') continue;
      await this.record(migration.id, scopeKey, current => ({
        ...current,
        status: 'blocked',
        error: `Waiting for ${entry.id} to finish in this project.`,
      }));
      return 'blocked';
    }
    return this.runData(
      migration,
      { scope: 'project', orgId: project.orgId, factoryProjectId: project.factoryProjectId },
      scopeKey,
    );
  }

  private async runSchema(migration: FactorySchemaMigration): Promise<ScopeResult> {
    await this.renew();
    const startedAt = this.now();
    try {
      await this.storage.ensureCollections([...migration.collections]);
      for (const collection of migration.collections) {
        if (!(await this.storage.collectionExists?.(collection.name))) {
          throw new Error(`Collection ${collection.name} could not be confirmed after it was created.`);
        }
      }
    } catch (error) {
      if (error instanceof MigrationLeaseLost) throw error;
      await this.record(migration.id, GLOBAL_SCOPE_KEY, current => ({
        ...current,
        status: 'failed',
        attempts: current.attempts + 1,
        started_at: current.started_at ?? startedAt,
        error: errorText(error),
      }));
      return 'failed';
    }
    await this.record(migration.id, GLOBAL_SCOPE_KEY, current => ({
      ...current,
      status: 'done',
      attempts: current.attempts + 1,
      started_at: current.started_at ?? startedAt,
      finished_at: this.now(),
      error: null,
    }));
    return 'done';
  }

  /** Registers what the migration uses, or blocks its scope while a collection is missing. */
  private async registerUses(migration: FactoryDataMigration, scopeKey: string): Promise<boolean> {
    const missing: string[] = [];
    for (const collection of migration.uses) {
      if (!this.storage.collectionExists) throw new Error('This storage backend cannot report which tables exist.');
      if (!(await this.storage.collectionExists(collection.name))) missing.push(collection.name);
    }
    if (missing.length > 0) {
      await this.record(migration.id, scopeKey, current => ({
        ...current,
        status: 'blocked',
        error: `Missing collections: ${missing.join(', ')}.`,
      }));
      return false;
    }
    await this.storage.ensureCollections([...migration.uses]);
    return true;
  }

  private async runData(
    migration: FactoryDataMigration,
    target: FactoryMigrationTarget,
    scopeKey: string,
  ): Promise<ScopeResult> {
    const { storage, options } = this;
    const lease = this.lease;
    if ((await readScopeRow(storage.ops, migration.id, scopeKey))?.status === 'done') return 'done';
    if (!(await this.registerUses(migration, scopeKey))) return 'blocked';
    const retries = options.maxBatchRetries ?? DEFAULT_BATCH_RETRIES;
    const maxPasses = options.maxResidualPasses ?? DEFAULT_RESIDUAL_PASSES;
    let cursor = (await readScopeRow(storage.ops, migration.id, scopeKey))?.cursor ?? undefined;
    let firstBatch = true;
    let passes = 0;

    for (;;) {
      if (options.signal?.aborted) return 'aborted';
      await this.renew();
      const bump = firstBatch ? 1 : 0;
      let committed = false;
      let next: FactoryMigrationCursor | null = null;
      let failure: unknown;
      for (let attempt = 0; attempt <= retries && !committed; attempt++) {
        try {
          next = await storage.withTransaction(async ops => {
            await fenced(ops, lease);
            const current = (await readScopeRow(ops, migration.id, scopeKey)) ?? emptyScopeRow(migration.id, scopeKey);
            const after = await migration.batch({ ops, target, cursor });
            await saveScopeRow(ops, {
              ...current,
              status: 'running',
              attempts: current.attempts + bump,
              started_at: current.started_at ?? this.now(),
              finished_at: null,
              cursor: after,
              error: null,
            });
            return after;
          });
          committed = true;
        } catch (error) {
          if (error instanceof MigrationLeaseLost) throw error;
          failure = error;
        }
      }
      if (!committed) {
        await this.record(migration.id, scopeKey, current => ({
          ...current,
          status: 'failed',
          attempts: current.attempts + bump,
          started_at: current.started_at ?? this.now(),
          error: errorText(failure),
        }));
        return 'failed';
      }
      firstBatch = false;
      await options.afterBatch?.({ migrationId: migration.id, scopeKey, cursor: next });
      if (next !== null) {
        cursor = next;
        continue;
      }

      // The scan reached the end. A cursor is progress, not proof: count what is still left.
      const remaining = await storage.withTransaction(async ops => {
        await fenced(ops, lease);
        const left = await migration.residual({ ops, target });
        const current = (await readScopeRow(ops, migration.id, scopeKey)) ?? emptyScopeRow(migration.id, scopeKey);
        await saveScopeRow(
          ops,
          left === 0
            ? { ...current, status: 'done', cursor: null, finished_at: this.now(), error: null }
            : { ...current, cursor: null },
        );
        return left;
      });
      if (remaining === 0) return 'done';
      passes++;
      if (passes >= maxPasses) {
        await this.record(migration.id, scopeKey, current => ({
          ...current,
          status: 'failed',
          error: `Residual rows remain: ${remaining} still need this migration after ${passes} full scans.`,
        }));
        return 'failed';
      }
      cursor = undefined;
    }
  }

  private async renew(): Promise<void> {
    await renewLease(this.storage, this.lease, { ttlMs: this.ttlMs, now: this.now() });
  }

  /** Changes one scope row under the fence. */
  private async record(
    migrationId: string,
    scopeKey: string,
    change: (current: MigrationScopeState) => MigrationScopeState,
  ): Promise<void> {
    await this.storage.withTransaction(async ops => {
      await fenced(ops, this.lease);
      const current = (await readScopeRow(ops, migrationId, scopeKey)) ?? emptyScopeRow(migrationId, scopeKey);
      await saveScopeRow(ops, change(current));
    });
  }
}

/**
 * Where each entry stands, from the journal and a fresh project inventory. A project entry counts
 * every project in the store now, so a project created after the entry ran keeps it unfinished.
 */
export async function summarizeMigrations(
  storage: FactoryStorage,
  migrations: readonly FactoryMigration[],
  projectFilter?: ProjectScope,
): Promise<Pick<MigrationRunReport, 'entries' | 'complete'>> {
  let projects = await listProjectScopes(storage);
  if (projectFilter) {
    projects = projects.filter(
      project => project.orgId === projectFilter.orgId && project.factoryProjectId === projectFilter.factoryProjectId,
    );
  }
  const projectKeys = projects.map(project => projectScopeKey(project.orgId, project.factoryProjectId));
  const rows = await readScopeRows(
    storage.ops,
    migrations.map(migration => migration.id),
  );
  const entries = migrations.map((migration): MigrationEntryReport => {
    const keys = migration.scope === 'global' ? [GLOBAL_SCOPE_KEY] : projectKeys;
    const byKey = new Map(rows.filter(row => row.migration_id === migration.id).map(row => [row.scope_key, row]));
    const scopes: MigrationScopeCounts = { done: 0, pending: 0, running: 0, failed: 0, blocked: 0 };
    const errors: MigrationEntryReport['errors'] = [];
    for (const key of keys) {
      const row = byKey.get(key);
      scopes[row?.status ?? 'pending']++;
      if (row?.error) errors.push({ scopeKey: key, error: boundError(row.error) });
    }
    const status: MigrationScopeStatus =
      scopes.done === keys.length
        ? 'done'
        : scopes.failed > 0
          ? 'failed'
          : scopes.blocked > 0
            ? 'blocked'
            : scopes.running > 0
              ? 'running'
              : 'pending';
    return { id: migration.id, kind: migration.kind, scope: migration.scope, status, scopes, errors };
  });
  return { entries, complete: !projectFilter && entries.every(entry => entry.status === 'done') };
}
