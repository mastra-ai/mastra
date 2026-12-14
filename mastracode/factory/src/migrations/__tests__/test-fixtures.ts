import { randomUUID } from 'node:crypto';
import type { CollectionSchema, FactoryStorage, FactoryStorageOps } from '@mastra/core/storage';
import { FACTORY_PROJECTS_SCHEMA } from '../../storage/domains/projects/base.js';
import { defineMigration } from '../define.js';
import type { FactoryMigration, FactoryMigrationContext } from '../define.js';

/**
 * Test-only descriptors and seed data. Cards keep a setting in metadata; the migrations move it
 * into a dedicated collection, the shape the work-item split had.
 */
export const TEST_CARDS_SCHEMA: CollectionSchema = {
  name: 'migration_test_cards',
  columns: {
    id: { type: 'text', primaryKey: true },
    org_id: { type: 'text' },
    project_id: { type: 'text' },
    status: { type: 'text' },
    metadata: { type: 'json' },
    revision: { type: 'integer' },
    deleted_at: { type: 'timestamp', nullable: true },
    updated_at: { type: 'timestamp' },
  },
};

export const TEST_SETTINGS_SCHEMA: CollectionSchema = {
  name: 'migration_test_settings',
  columns: {
    card_id: { type: 'text', primaryKey: true },
    org_id: { type: 'text' },
    project_id: { type: 'text' },
    setting: { type: 'text' },
    source_revision: { type: 'integer' },
  },
};

export const TEST_MARKERS_SCHEMA: CollectionSchema = {
  name: 'migration_test_markers',
  columns: { id: { type: 'text', primaryKey: true }, written_at: { type: 'timestamp' } },
};

export interface TestCardRow extends Record<string, unknown> {
  id: string;
  org_id: string;
  project_id: string;
  status: 'open' | 'terminal';
  metadata: { setting?: string; poison?: boolean };
  revision: number;
  deleted_at: Date | null;
  updated_at: Date;
}

export interface TestSettingRow extends Record<string, unknown> {
  card_id: string;
  org_id: string;
  project_id: string;
  setting: string;
  source_revision: number;
}

export interface TestMigrationHooks {
  /** Rows per batch; small so every scope takes several batches. */
  pageSize?: number;
  /** Runs inside each backfill batch transaction, before the batch reads. */
  beforeBackfillBatch?: (ctx: FactoryMigrationContext) => Promise<void>;
  /** Runs inside each global batch transaction, before the batch writes. */
  beforeGlobalBatch?: (ctx: FactoryMigrationContext) => Promise<void>;
  /** Makes the backfill skip cards a correct migration should copy, so the residual never reaches zero. */
  skipCardIds?: ReadonlySet<string>;
}

function projectOf(ctx: Pick<FactoryMigrationContext, 'target'>): { org_id: string; project_id: string } {
  if (ctx.target.scope !== 'project') throw new Error('The test backfill runs per project.');
  return { org_id: ctx.target.orgId, project_id: ctx.target.factoryProjectId };
}

async function cardsNeedingCopy(ops: FactoryStorageOps, scope: { org_id: string; project_id: string }) {
  const cards = await ops.findMany<TestCardRow>(TEST_CARDS_SCHEMA.name, { ...scope, deleted_at: null });
  const copied = new Set(
    (await ops.findMany<TestSettingRow>(TEST_SETTINGS_SCHEMA.name, scope)).map(row => row.card_id),
  );
  return cards.filter(card => typeof card.metadata?.setting === 'string' && !copied.has(card.id));
}

export function testMigrations(hooks: TestMigrationHooks = {}): FactoryMigration[] {
  const pageSize = hooks.pageSize ?? 2;
  return [
    defineMigration({
      id: '0001_test_schema',
      kind: 'schema',
      scope: 'global',
      rollout: { stage: 'expand' },
      collections: [TEST_SETTINGS_SCHEMA, TEST_MARKERS_SCHEMA],
    }),
    defineMigration({
      id: '0002_test_backfill',
      kind: 'data',
      scope: 'project',
      prerequisites: ['0001_test_schema'],
      rollout: { stage: 'expand' },
      uses: [TEST_CARDS_SCHEMA, TEST_SETTINGS_SCHEMA],
      async batch(ctx) {
        await hooks.beforeBackfillBatch?.(ctx);
        const scope = projectOf(ctx);
        const cards = await ctx.ops.findMany<TestCardRow>(
          TEST_CARDS_SCHEMA.name,
          { ...scope, deleted_at: null },
          {
            orderBy: [['id', 'asc']],
            limit: pageSize,
            ...(ctx.cursor ? { cursor: { values: [String(ctx.cursor.id)] } } : {}),
          },
        );
        for (const card of cards) {
          if (card.metadata?.poison) throw new Error(`Card ${card.id} cannot be copied.`);
          const setting = card.metadata?.setting;
          if (typeof setting !== 'string' || hooks.skipCardIds?.has(card.id)) continue;
          // The app may already have written the new field; its value wins over the old one.
          if (await ctx.ops.findOne(TEST_SETTINGS_SCHEMA.name, { card_id: card.id })) continue;
          await ctx.ops.insertOne<TestSettingRow>(TEST_SETTINGS_SCHEMA.name, {
            card_id: card.id,
            ...scope,
            setting,
            source_revision: card.revision,
          });
        }
        return cards.length < pageSize ? null : { id: cards[cards.length - 1]!.id };
      },
      async residual(ctx) {
        return (await cardsNeedingCopy(ctx.ops, projectOf(ctx))).length;
      },
    }),
    defineMigration({
      id: '0003_test_global',
      kind: 'data',
      scope: 'global',
      prerequisites: ['0002_test_backfill'],
      rollout: { stage: 'expand' },
      uses: [TEST_MARKERS_SCHEMA],
      async batch(ctx) {
        await hooks.beforeGlobalBatch?.(ctx);
        if (!(await ctx.ops.findOne(TEST_MARKERS_SCHEMA.name, { id: 'barrier' }))) {
          await ctx.ops.insertOne(TEST_MARKERS_SCHEMA.name, { id: 'barrier', written_at: new Date() });
        }
        return null;
      },
      async residual(ctx) {
        return (await ctx.ops.findOne(TEST_MARKERS_SCHEMA.name, { id: 'barrier' })) ? 0 : 1;
      },
    }),
  ];
}

export async function insertTestProject(ops: FactoryStorageOps, orgId: string): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await ops.insertOne(FACTORY_PROJECTS_SCHEMA.name, {
    id,
    org_id: orgId,
    created_by: 'migration-test',
    name: `project ${id}`,
    created_at: now,
    updated_at: now,
  });
  return id;
}

export async function insertTestCard(
  ops: FactoryStorageOps,
  card: Pick<TestCardRow, 'id' | 'org_id' | 'project_id'> & Partial<TestCardRow>,
): Promise<void> {
  await ops.insertOne<TestCardRow>(TEST_CARDS_SCHEMA.name, {
    status: 'open',
    metadata: {},
    revision: 1,
    deleted_at: null,
    updated_at: new Date(),
    ...card,
  });
}

export interface TestSeed {
  projects: { orgId: string; factoryProjectId: string; dormant: boolean }[];
  /** Card ids a correct backfill copies, per project id. */
  expected: Map<string, string[]>;
}

/**
 * Two orgs and three projects. One project in each org is dormant: it has cards and nothing has
 * opened it since. Each project has open, terminal, tombstoned, and setting-less cards, more than
 * one batch's worth.
 */
export async function seedTestStore(storage: FactoryStorage): Promise<TestSeed> {
  await storage.ensureCollections([FACTORY_PROJECTS_SCHEMA, TEST_CARDS_SCHEMA]);
  const layout: { orgId: string; dormant: boolean }[] = [
    { orgId: 'org-a', dormant: false },
    { orgId: 'org-a', dormant: true },
    { orgId: 'org-b', dormant: false },
  ];
  const seed: TestSeed = { projects: [], expected: new Map() };
  for (const [index, { orgId, dormant }] of layout.entries()) {
    const projectId = await insertTestProject(storage.ops, orgId);
    seed.projects.push({ orgId, factoryProjectId: projectId, dormant });
    const scope = { org_id: orgId, project_id: projectId };
    const prefix = `p${index}`;
    await insertTestCard(storage.ops, { id: `${prefix}-open-1`, ...scope, metadata: { setting: `${prefix}-a` } });
    await insertTestCard(storage.ops, { id: `${prefix}-open-2`, ...scope, metadata: { setting: `${prefix}-b` } });
    await insertTestCard(storage.ops, { id: `${prefix}-open-3`, ...scope, metadata: {} });
    await insertTestCard(storage.ops, {
      id: `${prefix}-terminal`,
      ...scope,
      status: 'terminal',
      metadata: { setting: `${prefix}-c` },
    });
    await insertTestCard(storage.ops, {
      id: `${prefix}-tombstoned`,
      ...scope,
      metadata: { setting: `${prefix}-gone` },
      deleted_at: new Date(),
    });
    seed.expected.set(projectId, [`${prefix}-open-1`, `${prefix}-open-2`, `${prefix}-terminal`]);
  }
  return seed;
}

export async function readSettings(storage: FactoryStorage): Promise<TestSettingRow[]> {
  await storage.ensureCollections([TEST_SETTINGS_SCHEMA]);
  return storage.ops.findMany<TestSettingRow>(TEST_SETTINGS_SCHEMA.name, {}, { orderBy: [['card_id', 'asc']] });
}
