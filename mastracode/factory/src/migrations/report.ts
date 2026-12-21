import type { FactoryMigration, FactoryMigrationKind, FactoryMigrationScope } from './define.js';
import type { ProjectScope } from './inventory.js';
import { boundError, GLOBAL_SCOPE_KEY, projectScopeKey } from './journal.js';
import type { MigrationScopeRow, MigrationScopeStatus } from './journal.js';

export type MigrationMode = 'apply' | 'status' | 'dry-run';

export type MigrationScopeCounts = Record<MigrationScopeStatus, number>;

/** A collection an entry needs that cannot be used as the store stands. */
export interface MigrationMissingCollection {
  collection: string;
  /** Why: the table is absent, differs from its declared schema, or cannot be checked. */
  reason: string;
  /** The earlier entry that creates it, when one does. */
  createdBy?: string;
}

export interface MigrationEntryReport {
  id: string;
  kind: FactoryMigrationKind;
  scope: FactoryMigrationScope;
  status: MigrationScopeStatus;
  scopes: MigrationScopeCounts;
  /** Bounded messages per scope: why it failed or is blocked, or warnings a migration kept on a done scope. They can quote stored values. */
  errors: { scopeKey: string; error: string }[];
  /** Why the entry reads as it does when the journal cannot say, such as a store never migrated. */
  note?: string;
  /**
   * Dry-run only: what each unfinished scope still needs, from the entry's residual check. `rows` is
   * the sum of those checks: a row count, or projects still due for migrations whose residual returns
   * 0 or 1 per project, like the built-in board migrations.
   */
  estimate?: { rows: number; byScope: Record<string, number> };
  /** Dry-run only: collections the entry needs that the store cannot provide yet. */
  missing?: MigrationMissingCollection[];
}

/**
 * How the run ended. `finished` means it did all it could: entries may still be failed or blocked.
 * `leaseHeld` means another run holds the store and this one changed nothing. `inspected` ends a
 * status or dry-run; `notInspectable` means it could not read the store without changing it.
 */
export type MigrationRunOutcome = 'finished' | 'leaseHeld' | 'leaseLost' | 'aborted' | 'inspected' | 'notInspectable';

export interface MigrationRunReport {
  mode: MigrationMode;
  owner: string;
  outcome: MigrationRunOutcome;
  /** Who holds the store lease, when another run does. */
  leasedBy?: { owner: string; expiresAt: Date };
  /** Whether the store has a migration journal. Status and dry-run never create one. */
  journal?: 'bootstrapped' | 'missing';
  /** Why a status or dry-run could not read the store. */
  error?: string;
  entries: MigrationEntryReport[];
  /** Every entry is done for the whole store. Never true for a project-filtered run. */
  complete: boolean;
  partial: boolean;
}

/** Keeps the projects one filtered run is about. */
export function filterProjects(projects: readonly ProjectScope[], filter?: ProjectScope): ProjectScope[] {
  if (!filter) return [...projects];
  return projects.filter(
    project => project.orgId === filter.orgId && project.factoryProjectId === filter.factoryProjectId,
  );
}

/**
 * Where each entry stands, from journal rows and a project inventory. A project entry counts every
 * project given, so a project created after the entry ran keeps it unfinished.
 */
export function summarize(
  migrations: readonly FactoryMigration[],
  projects: readonly ProjectScope[],
  rows: readonly MigrationScopeRow[],
  projectFilter?: ProjectScope,
): Pick<MigrationRunReport, 'entries' | 'complete'> {
  const projectKeys = filterProjects(projects, projectFilter).map(project =>
    projectScopeKey(project.orgId, project.factoryProjectId),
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
