import type { FactoryStorage } from '@mastra/core/storage';

import type { BoardRegistry } from '../boards/registry.js';
import { describeCheck, registerAdditively } from './catalog.js';
import { MigrationBlocked } from './define.js';
import type {
  FactoryDataMigration,
  FactoryMigration,
  FactoryMigrationCursor,
  FactoryMigrationTarget,
  FactorySchemaMigration,
} from './define.js';
import { inspectMigrations } from './inspect.js';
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
import type { MigrationLease, MigrationScopeState } from './journal.js';
import { filterProjects, summarize } from './report.js';
import type { MigrationMode, MigrationRunOutcome, MigrationRunReport } from './report.js';

export type {
  MigrationEntryReport,
  MigrationMissingCollection,
  MigrationMode,
  MigrationRunOutcome,
  MigrationRunReport,
  MigrationScopeCounts,
} from './report.js';

const DEFAULT_LEASE_TTL_MS = 60_000;
const DEFAULT_BATCH_RETRIES = 2;
const DEFAULT_RESIDUAL_PASSES = 3;
/** Times one run goes back for projects created while a global entry ran, before leaving it for the next run. */
const MAX_GLOBAL_REVISITS = 3;

export interface RunMigrationsOptions {
  storage: FactoryStorage;
  migrations: readonly FactoryMigration[];
  /** `status` and `dry-run` read the store and change nothing; see {@link inspectMigrations}. */
  mode: MigrationMode;
  /** Names this run in the lease, so another run can say who holds it. */
  owner: string;
  /** Stops the run at the next batch boundary; the scope keeps its committed cursor. */
  signal?: AbortSignal;
  /** Runs project work for this one project only. Such a run never finishes a store-wide entry. */
  projectFilter?: ProjectScope;
  /** The code boards migrations see; Factory's own when omitted. */
  boards?: BoardRegistry;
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

/** `again`: a global entry finished, but a project created meanwhile still needs the entries before it. */
type ScopeResult = 'done' | 'failed' | 'blocked' | 'aborted' | 'again';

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
  if (options.mode !== 'apply') {
    return inspectMigrations({
      storage,
      migrations: options.migrations,
      mode: options.mode,
      owner,
      ...(options.projectFilter ? { projectFilter: options.projectFilter } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.boards ? { boards: options.boards } : {}),
    });
  }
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
  readonly #boards: BoardRegistry | undefined;
  /** Each `prepare` once per run, however many migrations share it. */
  readonly #prepared = new Set<FactoryDataMigration['prepare']>();

  constructor(
    private readonly options: RunMigrationsOptions,
    readonly lease: MigrationLease,
    private readonly now: () => Date,
    private readonly ttlMs: number,
  ) {
    this.#boards = options.boards;
  }

  private get storage(): FactoryStorage {
    return this.options.storage;
  }

  async execute(): Promise<MigrationRunOutcome> {
    for (let visit = 0; visit <= MAX_GLOBAL_REVISITS; visit++) {
      const outcome = await this.pass();
      if (outcome !== 'again') return outcome;
    }
    return 'finished';
  }

  private async pass(): Promise<MigrationRunOutcome | 'again'> {
    const { migrations, projectFilter } = this.options;
    for (const [index, migration] of migrations.entries()) {
      const earlier = migrations.slice(0, index);
      if (migration.scope === 'global') {
        if ((await readScopeRow(this.storage.ops, migration.id, GLOBAL_SCOPE_KEY))?.status === 'done') continue;
        // A filtered run cannot tell whether every project is ready, so it stops at the barrier.
        if (projectFilter) return 'finished';
        if (!(await this.allDone(earlier))) return 'finished';
        if (this.options.signal?.aborted) return 'aborted';
        const result =
          migration.kind === 'schema'
            ? await this.runSchema(migration)
            : await this.runData(migration, { scope: 'global' }, GLOBAL_SCOPE_KEY, () => this.allDone(earlier));
        if (result === 'aborted' || result === 'again') return result;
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
    return filterProjects(await listProjectScopes(this.storage), this.options.projectFilter);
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
      for (const collection of migration.collections) {
        const check = await registerAdditively(this.storage, collection);
        if (check.state === 'missing') await this.storage.ensureCollections([collection]);
        else if (check.state !== 'ready') throw new Error(`${describeCheck(collection.name, check)}.`);
      }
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

  /**
   * Registers what the migration uses, adding columns or indexes a release declared, or stops the
   * scope while a collection is missing or differs in a way registering would relax or rebuild
   * (for example, NOT NULL on a column the descriptor does not declare). Those are left untouched.
   */
  private async registerUses(migration: FactoryDataMigration, scopeKey: string): Promise<ScopeResult | undefined> {
    const missing: string[] = [];
    const other: string[] = [];
    try {
      for (const collection of migration.uses) {
        const check = await registerAdditively(this.storage, collection);
        if (check.state === 'missing') missing.push(collection.name);
        else if (check.state !== 'ready') other.push(`${describeCheck(collection.name, check)}.`);
      }
      if (missing.length === 0 && other.length === 0 && migration.prepare && !this.#prepared.has(migration.prepare)) {
        await migration.prepare(this.storage);
        this.#prepared.add(migration.prepare);
      }
    } catch (error) {
      await this.record(migration.id, scopeKey, current => ({ ...current, status: 'failed', error: errorText(error) }));
      return 'failed';
    }
    if (missing.length > 0 || other.length > 0) {
      const problems = [...(missing.length > 0 ? [`Missing collections: ${missing.join(', ')}.`] : []), ...other];
      await this.record(migration.id, scopeKey, current => ({
        ...current,
        status: 'blocked',
        error: problems.join(' '),
      }));
      return 'blocked';
    }
    return undefined;
  }

  /**
   * `ready` guards a global entry's completion: it must still hold, with a fresh inventory, when the
   * entry would be recorded done, so a project created while the entry ran gets the entries before it first.
   */
  private async runData(
    migration: FactoryDataMigration,
    target: FactoryMigrationTarget,
    scopeKey: string,
    ready?: () => Promise<boolean>,
  ): Promise<ScopeResult> {
    const { storage, options } = this;
    const lease = this.lease;
    if ((await readScopeRow(storage.ops, migration.id, scopeKey))?.status === 'done') return 'done';
    if (options.signal?.aborted) return 'aborted';
    const unusable = await this.registerUses(migration, scopeKey);
    if (unusable) return unusable;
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
        if (attempt > 0 && options.signal?.aborted) return 'aborted';
        const warnings: string[] = [];
        try {
          next = await storage.withTransaction(async ops => {
            await fenced(ops, lease);
            const current = (await readScopeRow(ops, migration.id, scopeKey)) ?? emptyScopeRow(migration.id, scopeKey);
            // Each attempt gets its own copy, so a batch that mutates its cursor and throws can't move the retry.
            const after = await migration.batch({
              ops,
              target,
              cursor: cursor === undefined ? undefined : structuredClone(cursor),
              storage,
              boards: this.#boards,
              warn: message => warnings.push(message),
            });
            await saveScopeRow(ops, {
              ...current,
              status: 'running',
              attempts: current.attempts + bump,
              started_at: current.started_at ?? this.now(),
              finished_at: null,
              cursor: after,
              // A batch's warnings stay on the row through done; the next batch replaces them.
              error: warnings.length > 0 ? boundError(warnings.join(' ')) : null,
            });
            return after;
          });
          committed = true;
        } catch (error) {
          if (error instanceof MigrationLeaseLost) throw error;
          if (error instanceof MigrationBlocked) {
            await this.record(migration.id, scopeKey, current => ({
              ...current,
              status: 'blocked',
              started_at: current.started_at ?? this.now(),
              error: errorText(error),
            }));
            return 'blocked';
          }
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
      await options.afterBatch?.({ migrationId: migration.id, scopeKey, cursor: structuredClone(next) });
      if (options.signal?.aborted) return 'aborted';
      if (next !== null) {
        cursor = next;
        continue;
      }

      // The scan reached the end. A cursor is progress, not proof: count what is still left.
      let unready = false;
      let remaining: number | undefined;
      for (let attempt = 0; attempt <= retries && remaining === undefined; attempt++) {
        if (attempt > 0 && options.signal?.aborted) return 'aborted';
        try {
          remaining = await storage.withTransaction(async ops => {
            await fenced(ops, lease);
            const left = await migration.residual({ ops, target, storage, boards: this.#boards, warn: () => {} });
            unready = left === 0 && ready !== undefined && !(await ready());
            const current = (await readScopeRow(ops, migration.id, scopeKey)) ?? emptyScopeRow(migration.id, scopeKey);
            await saveScopeRow(
              ops,
              left === 0 && !unready
                ? { ...current, status: 'done', cursor: null, finished_at: this.now() }
                : { ...current, cursor: null },
            );
            return left;
          });
        } catch (error) {
          if (error instanceof MigrationLeaseLost) throw error;
          failure = error;
        }
      }
      if (remaining === undefined) {
        await this.record(migration.id, scopeKey, current => ({
          ...current,
          status: 'failed',
          error: errorText(failure),
        }));
        return 'failed';
      }
      if (remaining === 0) {
        // A project created between the check in the transaction and its commit reopens the entry.
        if (unready || (ready && !(await ready()))) return this.revisit(migration.id, scopeKey);
        return 'done';
      }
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

  private async revisit(migrationId: string, scopeKey: string): Promise<ScopeResult> {
    await this.record(migrationId, scopeKey, current => ({
      ...current,
      status: 'pending',
      cursor: null,
      finished_at: null,
      error: 'A project created while this ran still needs the migrations before it; it runs again after them.',
    }));
    return 'again';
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

/** Where each entry stands, from the journal and a fresh project inventory. Apply mode only: the journal must be registered. */
export async function summarizeMigrations(
  storage: FactoryStorage,
  migrations: readonly FactoryMigration[],
  projectFilter?: ProjectScope,
): Promise<Pick<MigrationRunReport, 'entries' | 'complete'>> {
  const rows = await readScopeRows(
    storage.ops,
    migrations.map(migration => migration.id),
  );
  // Only project entries need the inventory; skipping it keeps an empty registry off factory_projects.
  const projects = migrations.some(migration => migration.scope === 'project') ? await listProjectScopes(storage) : [];
  return summarize(migrations, projects, rows, projectFilter);
}
