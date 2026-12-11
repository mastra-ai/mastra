import { UniqueViolationError } from '@mastra/core/storage';
import type { CollectionSchema, FactoryStorage, FactoryStorageOps } from '@mastra/core/storage';
import { checkCollection, describeCheck } from './catalog.js';
import type { FactoryMigrationCursor } from './define.js';

/**
 * What each store has run: one row per migration and scope, plus one control row that holds the
 * store-wide lease. The lease's fence only grows, so a runner that lost the lease can tell, and a
 * write it makes after losing it cannot commit.
 */
export const FACTORY_MIGRATIONS_SCHEMA: CollectionSchema = {
  name: 'factory_migrations',
  columns: {
    id: { type: 'uuid-pk' },
    migration_id: { type: 'text' },
    scope_key: { type: 'text' },
    status: { type: 'text' },
    attempts: { type: 'integer', default: 0 },
    started_at: { type: 'timestamp', nullable: true },
    finished_at: { type: 'timestamp', nullable: true },
    cursor: { type: 'json', nullable: true },
    error: { type: 'text', nullable: true },
    lease_owner: { type: 'text', nullable: true },
    lease_expires_at: { type: 'timestamp', nullable: true },
    fence: { type: 'integer', nullable: true },
    updated_at: { type: 'timestamp' },
  },
  uniqueIndexes: [{ name: 'factory_migrations_migration_scope_idx', columns: ['migration_id', 'scope_key'] }],
};

/** The control row's migration id. Not a valid migration id, so it never names a real entry. */
export const CONTROL_MIGRATION_ID = '__control__';
/** The scope key of work done once per store. Project keys always start with `project:`. */
export const GLOBAL_SCOPE_KEY = '__store__';

const MAX_ERROR_LENGTH = 1_000;
const MAX_CLAIM_ATTEMPTS = 5;
const MAX_BOOTSTRAP_ATTEMPTS = 3;

export type MigrationScopeStatus = 'pending' | 'running' | 'failed' | 'blocked' | 'done';

/** One scope's state as callers write it. */
export interface MigrationScopeState {
  migration_id: string;
  scope_key: string;
  status: MigrationScopeStatus;
  attempts: number;
  started_at: Date | null;
  finished_at: Date | null;
  cursor: FactoryMigrationCursor | null;
  error: string | null;
}

export interface MigrationScopeRow extends MigrationScopeState, Record<string, unknown> {
  updated_at: Date;
}

interface ControlRow extends Record<string, unknown> {
  id: string;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  fence: number | null;
}

export interface MigrationLease {
  owner: string;
  fence: number;
}

export type ClaimResult = ({ claimed: true } & MigrationLease) | { claimed: false; heldBy: string; expiresAt: Date };

/** A runner wrote after another runner took the store lease; its transaction rolls back. */
export class MigrationLeaseLost extends Error {
  constructor(owner: string, fence: number) {
    super(`Migration lease for "${owner}" at fence ${fence} was taken over by another run.`);
    this.name = 'MigrationLeaseLost';
  }
}

/** One key per project, whatever characters the org or project id hold. */
export function projectScopeKey(orgId: string, factoryProjectId: string): string {
  return `project:${encodeURIComponent(orgId)}/${encodeURIComponent(factoryProjectId)}`;
}

export function boundError(message: string): string {
  return message.length > MAX_ERROR_LENGTH ? message.slice(0, MAX_ERROR_LENGTH) : message;
}

const CONTROL = { migration_id: CONTROL_MIGRATION_ID, scope_key: GLOBAL_SCOPE_KEY };

/**
 * Creates the journal and its control row. Runners bootstrapping at once all succeed: a racing
 * DDL statement is retried, and the second control-row insert reads the first.
 */
export async function bootstrapJournal(storage: FactoryStorage): Promise<void> {
  // Registering an existing journal whose shape drifted would relax or rebuild it; refuse instead.
  const check = await checkCollection(storage, FACTORY_MIGRATIONS_SCHEMA);
  if (check.state === 'drift') throw new Error(describeCheck(FACTORY_MIGRATIONS_SCHEMA.name, check));
  for (let attempt = 1; ; attempt++) {
    try {
      await storage.ensureCollections([FACTORY_MIGRATIONS_SCHEMA]);
      break;
    } catch (error) {
      // Postgres can reject one of two concurrent CREATE TABLE IF NOT EXISTS; the other created it.
      if (attempt >= MAX_BOOTSTRAP_ATTEMPTS) throw error;
    }
  }
  try {
    await storage.ops.insertOne(FACTORY_MIGRATIONS_SCHEMA.name, {
      ...CONTROL,
      status: 'done',
      attempts: 0,
      fence: 0,
      updated_at: new Date(),
    });
  } catch (error) {
    if (!(error instanceof UniqueViolationError)) throw error;
  }
}

async function readControl(ops: FactoryStorageOps): Promise<ControlRow> {
  const row = await ops.findOne<ControlRow>(FACTORY_MIGRATIONS_SCHEMA.name, CONTROL);
  if (!row) throw new Error('The migration journal has no control row; bootstrap it first.');
  return row;
}

/** Who holds the store lease right now, if anyone does. */
export async function readLease(
  ops: FactoryStorageOps,
  now = new Date(),
): Promise<{ owner: string; expiresAt: Date; fence: number } | undefined> {
  const row = await ops.findOne<ControlRow>(FACTORY_MIGRATIONS_SCHEMA.name, CONTROL);
  if (!row?.lease_owner || !row.lease_expires_at || row.lease_expires_at <= now) return undefined;
  return { owner: row.lease_owner, expiresAt: row.lease_expires_at, fence: row.fence ?? 0 };
}

/**
 * Takes the store lease when it is free or expired, under a fence one higher than the last. A
 * claim only lands on the lease it read, so two runners claiming at once cannot both win, and a
 * holder that renews between a contender's read and its write keeps the lease.
 */
export async function claimLease(
  storage: FactoryStorage,
  { owner, ttlMs, now = () => new Date() }: { owner: string; ttlMs: number; now?: () => Date },
): Promise<ClaimResult> {
  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt++) {
    const row = await readControl(storage.ops);
    const at = now();
    if (row.lease_owner && row.lease_owner !== owner && row.lease_expires_at && row.lease_expires_at > at) {
      return { claimed: false, heldBy: row.lease_owner, expiresAt: row.lease_expires_at };
    }
    const fence = (row.fence ?? 0) + 1;
    const claimed = await storage.ops.updateMany(
      FACTORY_MIGRATIONS_SCHEMA.name,
      // The lease as read, not just its fence: a renewal keeps the fence but moves the expiry.
      { ...CONTROL, fence: row.fence, lease_owner: row.lease_owner, lease_expires_at: row.lease_expires_at },
      { lease_owner: owner, lease_expires_at: new Date(at.getTime() + ttlMs), fence, updated_at: at },
    );
    if (claimed === 1) return { claimed: true, owner, fence };
  }
  throw new Error('The migration lease kept changing under this claim.');
}

/** Extends a held lease. Throws {@link MigrationLeaseLost} when another run took it. */
export async function renewLease(
  storage: FactoryStorage,
  lease: MigrationLease,
  { ttlMs, now = new Date() }: { ttlMs: number; now?: Date },
): Promise<void> {
  const renewed = await storage.ops.updateMany(
    FACTORY_MIGRATIONS_SCHEMA.name,
    { ...CONTROL, lease_owner: lease.owner, fence: lease.fence },
    { lease_expires_at: new Date(now.getTime() + ttlMs), updated_at: now },
  );
  if (renewed !== 1) throw new MigrationLeaseLost(lease.owner, lease.fence);
}

/** Frees a held lease. The fence stays, so the next claim still moves past it. */
export async function releaseLease(storage: FactoryStorage, lease: MigrationLease): Promise<boolean> {
  const released = await storage.ops.updateMany(
    FACTORY_MIGRATIONS_SCHEMA.name,
    { ...CONTROL, lease_owner: lease.owner, fence: lease.fence },
    { lease_owner: null, lease_expires_at: null, updated_at: new Date() },
  );
  return released === 1;
}

/**
 * First statement of every batch transaction: touches the control row only while this lease
 * still holds it. On Postgres the row lock is held to commit, so a takeover waits for the batch;
 * on LibSQL the write transaction holds the file. Throws {@link MigrationLeaseLost} otherwise,
 * which rolls the batch back.
 */
export async function fenced(ops: FactoryStorageOps, lease: MigrationLease): Promise<void> {
  const touched = await ops.updateMany(
    FACTORY_MIGRATIONS_SCHEMA.name,
    { ...CONTROL, lease_owner: lease.owner, fence: lease.fence },
    { updated_at: new Date() },
  );
  if (touched !== 1) throw new MigrationLeaseLost(lease.owner, lease.fence);
}

/** Journal rows for the given migrations, every scope. The control row is never included. */
export async function readScopeRows(
  ops: FactoryStorageOps,
  migrationIds: readonly string[],
): Promise<MigrationScopeRow[]> {
  if (migrationIds.length === 0) return [];
  return ops.findMany<MigrationScopeRow>(FACTORY_MIGRATIONS_SCHEMA.name, { migration_id: { in: [...migrationIds] } });
}

export async function readScopeRow(
  ops: FactoryStorageOps,
  migrationId: string,
  scopeKey: string,
): Promise<MigrationScopeRow | null> {
  return ops.findOne<MigrationScopeRow>(FACTORY_MIGRATIONS_SCHEMA.name, {
    migration_id: migrationId,
    scope_key: scopeKey,
  });
}

/** Writes one scope's whole state. Callers read the row, change it, and save it in one transaction. */
export async function saveScopeRow(ops: FactoryStorageOps, row: MigrationScopeState): Promise<MigrationScopeRow> {
  return ops.upsertOne<MigrationScopeRow>(FACTORY_MIGRATIONS_SCHEMA.name, ['migration_id', 'scope_key'], {
    ...row,
    error: row.error === null ? null : boundError(row.error),
    updated_at: new Date(),
  });
}

/** A scope with no journal row yet: pending, no attempts, no cursor. */
export function emptyScopeRow(migrationId: string, scopeKey: string): MigrationScopeState {
  return {
    migration_id: migrationId,
    scope_key: scopeKey,
    status: 'pending',
    attempts: 0,
    started_at: null,
    finished_at: null,
    cursor: null,
    error: null,
  };
}
