import { randomUUID } from 'node:crypto';
import { DEFAULT_BOARD_ID } from '@internal/factory-contract';
import type { CollectionSchema, FactoryStorage, FactoryStorageOps } from '@mastra/core/storage';

import { ownReviewBoard } from '../boards/project-boards.js';
import { createBoardRegistry, defaultBoards } from '../boards/registry.js';
import type { BoardRegistry } from '../boards/registry.js';
import { applyBoardMigrationsWith } from '../storage/domains/boards/base.js';
import type { BoardMigrationContext, StoredBoardMigration, StoredBoardScope } from '../storage/domains/boards/base.js';
import {
  FACTORY_BOARD_DEFINITION_VERSIONS_SCHEMA,
  FACTORY_BOARD_PHASES_SCHEMA,
  FACTORY_BOARDS_SCHEMA,
} from '../storage/domains/boards/schemas.js';
import { FACTORY_PROJECTS_SCHEMA } from '../storage/domains/projects/base.js';
import type { RetiredAutomationSettings } from '../storage/domains/projects/base.js';
import { Cards } from '../storage/domains/work-items/cards.js';
import { readReviewBoardInUse } from '../storage/domains/work-items/legacy-review.js';
import type { ReviewBoardInUse } from '../storage/domains/work-items/legacy-review.js';
import {
  FACTORY_BOARD_ITEMS_SCHEMA,
  FACTORY_WORK_ITEM_SOURCES_SCHEMA,
  FACTORY_WORK_ITEM_SPLIT_STATE_SCHEMA,
  FACTORY_WORK_ITEMS_SCHEMA,
  WORK_ITEMS_SCHEMA,
} from '../storage/domains/work-items/work-item-schema.js';
import { readLegacyWatermark, readWorkItemSplitMarker } from '../work-items/split-migration.js';
import { describeCheck, registerAdditively } from './catalog.js';
import { defineMigration, MigrationBlocked } from './define.js';
import type { FactoryDataMigration, FactoryMigrationContext } from './define.js';

const VERSIONS = FACTORY_BOARD_DEFINITION_VERSIONS_SCHEMA.name;
/** Factory's own boards, for a run that has only the store. */
const BUILT_IN = createBoardRegistry();
/** What `migrateSelfReviewSwitch` throws while some cards can't be read. */
const CARDS_UNREAD = "the project's cards can't be read yet";
const BOARDS = FACTORY_BOARDS_SCHEMA.name;

interface VersionRow extends Record<string, unknown> {
  seeded_boards: string[] | null;
  applied_migrations: string[] | null;
}

/**
 * What `prepare` found of the card tables: no cards from before the work-item split, both legacy
 * tables registered unchanged, only the legacy cards table, a table registering would change, or
 * the legacy cards table without the split's own (a database no release with the split has started on),
 * or split tables the migration can't use.
 */
type LegacyTables = 'absent' | 'readable' | 'unmarked' | 'unreadable' | 'unsplit' | 'unusable';

/** The split's card tables, which a starting server creates and fills from the legacy table. */
const SPLIT_TABLES: readonly CollectionSchema[] = [
  FACTORY_BOARD_ITEMS_SCHEMA,
  FACTORY_WORK_ITEMS_SCHEMA,
  FACTORY_WORK_ITEM_SOURCES_SCHEMA,
];

const legacyTables = new WeakMap<FactoryStorage, LegacyTables>();
/** Why a legacy table is `unreadable`, or the split tables `unusable`, for the blocked message. */
const unreadableBecause = new WeakMap<FactoryStorage, string>();

async function readLegacyTables(storage: FactoryStorage): Promise<LegacyTables> {
  const legacy = Boolean(storage.collectionExists && (await storage.collectionExists(WORK_ITEMS_SCHEMA.name)));
  const missing: string[] = [];
  for (const schema of SPLIT_TABLES) {
    const check = await registerAdditively(storage, schema);
    if (check.state === 'missing') missing.push(schema.name);
    else if (check.state !== 'ready') {
      unreadableBecause.set(storage, `${describeCheck(schema.name, check)}.`);
      return 'unusable';
    }
  }
  if (missing.length > 0) {
    // A starting server creates them from the legacy table; without it, nothing will. The legacy
    // table must still be one the server can copy from, or the wait would never end.
    if (legacy) {
      const check = await registerAdditively(storage, WORK_ITEMS_SCHEMA);
      if (check.state === 'ready') return 'unsplit';
      unreadableBecause.set(storage, describeCheck(WORK_ITEMS_SCHEMA.name, check));
      return 'unreadable';
    }
    unreadableBecause.set(storage, `Missing collections: ${missing.join(', ')}.`);
    return 'unusable';
  }
  if (!legacy) return 'absent';
  for (const schema of [WORK_ITEMS_SCHEMA, FACTORY_WORK_ITEM_SPLIT_STATE_SCHEMA]) {
    const check = await registerAdditively(storage, schema);
    if (check.state === 'ready') continue;
    if (check.state === 'missing' && schema === FACTORY_WORK_ITEM_SPLIT_STATE_SCHEMA) return 'unmarked';
    unreadableBecause.set(storage, describeCheck(schema.name, check));
    return 'unreadable';
  }
  return 'readable';
}

/**
 * Whether cards from before the work-item split may still be missing from the split tables, as
 * `WorkItemsStorage.init()` decides it. Read in the batch's transaction, so a card a previous
 * release writes during the run counts. Unprepared, or where a table can't be read, cards may be unread.
 */
async function splitBackfillPending(ops: FactoryStorageOps, tables: LegacyTables | undefined): Promise<boolean> {
  if (tables === 'absent') return false;
  // Unsplit: the cards are only in the legacy table until a starting server copies them.
  if (tables === undefined || tables === 'unreadable' || tables === 'unsplit' || tables === 'unusable') return true;
  const newest = await readLegacyWatermark(ops);
  if (!newest) return false;
  const marker = tables === 'readable' ? await readWorkItemSplitMarker(ops) : null;
  return !(
    marker?.watermark &&
    marker.watermark.id === newest.id &&
    new Date(marker.watermark.updatedAt).getTime() === new Date(newest.updatedAt).getTime()
  );
}

function scopeOf(ctx: Pick<FactoryMigrationContext, 'target'>): StoredBoardScope {
  if (ctx.target.scope !== 'project') throw new Error('Board migrations run per project.');
  return { orgId: ctx.target.orgId, factoryProjectId: ctx.target.factoryProjectId };
}

function scopeWhere(scope: StoredBoardScope) {
  return { org_id: scope.orgId, factory_project_id: scope.factoryProjectId };
}

/**
 * Whether the migration applies to this Factory at all. A one-board migration rewrites only a
 * board Factory installs by default; a project setting carried into every board always applies.
 */
function applies(migration: StoredBoardMigration, boards: BoardRegistry | undefined): boolean {
  if (migration.boardKey === null) return true;
  const code = (boards ?? BUILT_IN).get(migration.boardKey);
  return code !== undefined && defaultBoards.includes(code);
}

/**
 * The migration as the boot preload runs it. Before any app upserts a board, a one-board migration
 * runs on the stored row unless Factory never stored that board in the project: then the row is
 * an app's, and the migration is recorded as applied without running.
 */
function asPreloadRuns(migration: StoredBoardMigration, version: VersionRow): StoredBoardMigration {
  if (migration.boardKey === null || version.seeded_boards === null) return migration;
  return version.seeded_boards.includes(migration.boardKey) ? migration : { ...migration, migrate: () => undefined };
}

async function retiredSettings(
  ops: FactoryStorageOps,
  scope: StoredBoardScope,
): Promise<RetiredAutomationSettings | null> {
  const row = await ops.findOne<{ auto_run_enabled: unknown; self_review_enabled: unknown }>(
    FACTORY_PROJECTS_SCHEMA.name,
    { org_id: scope.orgId, id: scope.factoryProjectId },
  );
  if (!row) return null;
  return { autoRunEnabled: Boolean(row.auto_run_enabled), selfReviewEnabled: Boolean(row.self_review_enabled) };
}

/** The phases cards sit in on each board, or null while some cards may not be readable yet. */
async function occupiedPhases(
  ops: FactoryStorageOps,
  scope: StoredBoardScope,
  boards: BoardRegistry | undefined,
  pending: boolean,
): Promise<ReadonlyMap<string, ReadonlySet<string>> | null> {
  if (pending) return null;
  const occupied = new Map<string, Set<string>>();
  // As the work-items domain asks once its split is done: a board of the project's own under
  // `review`, or open cards still on the retired Review board.
  const own = ownReviewBoard(boards ?? BUILT_IN);
  const reviewInUse: ReviewBoardInUse = async (reader, project) =>
    (await own(reader, project)) || readReviewBoardInUse(reader, project);
  const cards = new Cards(ops, false, undefined, reviewInUse);
  for (const card of await cards.findMany(scopeWhere(scope))) {
    const board = card.board ?? DEFAULT_BOARD_ID;
    const phases = occupied.get(board) ?? new Set<string>();
    for (const stage of card.stages) phases.add(stage);
    occupied.set(board, phases);
  }
  return occupied;
}

/** Read through the batch transaction's ops, as the load path reads through its own. */
async function migrationContext(
  ops: FactoryStorageOps,
  scope: StoredBoardScope,
  ctx: FactoryMigrationContext,
  pending: boolean,
): Promise<BoardMigrationContext> {
  const retired = await retiredSettings(ops, scope);
  return {
    retiredSettings: retired,
    occupiedPhases: retired ? await occupiedPhases(ops, scope, ctx.boards, pending) : null,
    codePhases: boardKey => {
      const code = (ctx.boards ?? BUILT_IN).get(boardKey);
      if (code) return new Set(Object.keys(code.phases));
      // Without the app's code boards, this one may be declared in code, which keeps its phases.
      if (!ctx.boards) {
        throw new MigrationBlocked(
          `Board "${boardKey}" may be declared in the app's code, which only factory.migrate() knows; run the migrations through it.`,
        );
      }
      return undefined;
    },
    warn: ctx.warn,
  };
}

/** Whether the project still needs the migration: it stores boards and hasn't recorded the key. */
async function needs(
  ops: FactoryStorageOps,
  scope: StoredBoardScope,
  migration: StoredBoardMigration,
  boards: BoardRegistry | undefined,
): Promise<{ version: VersionRow | null } | null> {
  if (!applies(migration, boards)) return null;
  const version = await ops.findOne<VersionRow>(VERSIONS, scopeWhere(scope));
  if (version?.applied_migrations?.includes(migration.key)) return null;
  // A project with no boards yet is seeded with current boards on its first load, which runs this then.
  const [board] = await ops.findMany(BOARDS, scopeWhere(scope), { limit: 1 });
  if (!board) return null;
  return { version };
}

const USES: readonly CollectionSchema[] = [
  FACTORY_BOARD_DEFINITION_VERSIONS_SCHEMA,
  FACTORY_BOARDS_SCHEMA,
  FACTORY_BOARD_PHASES_SCHEMA,
  FACTORY_PROJECTS_SCHEMA,
];

/**
 * One board-format migration on the numbered runner. Both it and the project load apply the
 * migration through {@link applyBoardMigrationsWith}, which records its key on the project's
 * board version row under a compare-and-set, so whichever runs first rewrites the boards and the
 * other finds the key and changes nothing.
 */
export function boardMigration(id: string, migration: StoredBoardMigration, previous?: string): FactoryDataMigration {
  return defineMigration({
    id,
    kind: 'data',
    scope: 'project',
    rollout: { stage: 'expand' },
    ...(previous ? { prerequisites: [previous] } : {}),
    uses: USES,
    estimates: 'projects',
    async prepare(storage) {
      legacyTables.set(storage, await readLegacyTables(storage));
    },
    async batch(ctx) {
      const scope = scopeOf(ctx);
      const pending = await needs(ctx.ops, scope, migration, ctx.boards);
      if (!pending) return null;
      if (!pending.version) {
        // Boards written before the version row existed: give the project one, as the load path does,
        // and commit it on its own. A board edit locks the board row and then the version row, so
        // holding a new version row while rewriting boards would deadlock with it.
        await ctx.ops.upsertOne(VERSIONS, ['org_id', 'factory_project_id'], {
          ...scopeWhere(scope),
          version: randomUUID(),
          updated_at: new Date(),
        });
        return { versionRow: 'created' };
      }
      const version = pending.version;
      const tables = legacyTables.get(ctx.storage);
      if (tables === 'unusable') throw new MigrationBlocked(unreadableBecause.get(ctx.storage)!);
      const waiting = await splitBackfillPending(ctx.ops, tables);
      try {
        await applyBoardMigrationsWith(ctx.ops, scope, [asPreloadRuns(migration, version)], ops =>
          migrationContext(ops, scope, ctx, waiting),
        );
      } catch (error) {
        // A migration that needs the cards throws while some can't be read. The backfill clears a
        // pending copy; a legacy table that doesn't match its declaration needs a person.
        if (waiting && error instanceof Error && error.message === CARDS_UNREAD) {
          if (tables === 'unreadable') {
            throw new MigrationBlocked(
              `Can't tell whether cards from before the work-item split were copied: ${unreadableBecause.get(ctx.storage)}.`,
            );
          }
          throw new MigrationBlocked(`Waiting for the work-item split to copy cards from before it: ${CARDS_UNREAD}.`);
        }
        throw error;
      }
      return null;
    },
    async residual(ctx) {
      return (await needs(ctx.ops, scopeOf(ctx), migration, ctx.boards)) ? 1 : 0;
    },
  });
}
