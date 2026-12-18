import { randomUUID } from 'node:crypto';

import { MastraError } from '@mastra/core/error';
import { TABLE_WORKFLOW_SNAPSHOT } from '@mastra/core/storage';
import type { StorageListWorkflowRunsInput, WorkflowsStorage } from '@mastra/core/storage';
import type { WorkflowRunState } from '@mastra/core/workflows';
import { MongoClient } from 'mongodb';
import type { Collection, Document } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MongoDBStore } from '../../index';
import type { MongoDBIndexConfig } from '../../types';

/**
 * Filtered `listWorkflowRuns()` reads always sort by `createdAt: -1`. The two filter indexes the
 * workflows domain published before this change (`resourceId_1`, `snapshot.status_1`) carry no
 * sort order, so the server either sorts in memory or walks the unfiltered `createdAt_-1` index.
 * These tests hold the fix: each filter has a compound index that also supplies `createdAt: -1`.
 */
const RESOURCE_INDEX = 'resourceId_1_createdAt_-1';
const STATUS_INDEX = 'snapshot.status_1_createdAt_-1';
const FILTER_INDEXES = [RESOURCE_INDEX, STATUS_INDEX];

/** The single-field filter indexes the fix replaces on fresh databases. */
const LEGACY_FILTER_INDEXES = ['resourceId_1', 'snapshot.status_1'];

/** The four defaults the fix leaves alone. */
const RETAINED_INDEXES = ['workflow_name_1_run_id_1', 'run_id_1', 'workflow_name_1', 'createdAt_-1'];

/** The six-index layout every database created before this change has. */
const PUBLISHED_DEFAULTS: MongoDBIndexConfig[] = [
  { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { workflow_name: 1, run_id: 1 }, options: { unique: true } },
  { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { run_id: 1 } },
  { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { workflow_name: 1 } },
  { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { resourceId: 1 } },
  { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { createdAt: -1 } },
  { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { 'snapshot.status': 1 } },
];

const URI = process.env.MONGODB_URL || 'mongodb://localhost:27017';

const WORKFLOW = 'indexed-workflow';
const OTHER_WORKFLOW = 'other-workflow';
const ROW_COUNT = 6_000;
const RESOURCE_COUNT = 40;
const START = Date.UTC(2026, 0, 1);

/**
 * A stored document's shape. `legacy-string` is the pre-schema snapshot format (a JSON string,
 * which cannot match a dotted `snapshot.status` predicate), and `legacy-no-resource` is a run
 * written before `resourceId` existed.
 */
type Flavor = 'object' | 'legacy-string' | 'legacy-no-resource';

interface SeedRow {
  workflowName: string;
  runId: string;
  resourceId: string | undefined;
  status: string;
  createdAt: Date;
  flavor: Flavor;
  /** Written through `persistWorkflowSnapshot` instead of a bulk insert. */
  publicWrite: boolean;
}

/**
 * The triage-shaped data set: many runs across many resources, workflows and statuses, each with
 * a distinct `createdAt` so newest-first order is unambiguous, plus legacy documents.
 */
function buildRows(): SeedRow[] {
  const rows: SeedRow[] = [];
  for (let i = 0; i < ROW_COUNT; i++) {
    const flavor: Flavor = i % 200 === 0 ? 'legacy-string' : i % 250 === 0 ? 'legacy-no-resource' : 'object';
    rows.push({
      workflowName: i % 5 === 0 ? OTHER_WORKFLOW : WORKFLOW,
      runId: `run-${i}`,
      resourceId:
        flavor === 'legacy-no-resource' ? undefined : `resource-${String(i % RESOURCE_COUNT).padStart(4, '0')}`,
      status: i % 100 === 7 ? 'suspended' : i % 10 === 3 ? 'running' : 'success',
      createdAt: new Date(START + i * 1000),
      flavor,
      publicWrite: flavor === 'object' && i % 700 === 0,
    });
  }
  return rows;
}

type Filters = Pick<StorageListWorkflowRunsInput, 'workflowName' | 'resourceId' | 'status'>;

function matchesFilters(row: SeedRow, filters: Filters): boolean {
  if (filters.workflowName && row.workflowName !== filters.workflowName) return false;
  if (filters.resourceId && row.resourceId !== filters.resourceId) return false;
  if (filters.status) {
    // A legacy string snapshot has no `snapshot.status` field for the predicate to match.
    if (row.flavor === 'legacy-string') return false;
    if (row.status !== filters.status) return false;
  }
  return true;
}

/** The rows the store must return for `filters`, newest first. */
function expectedRows(rows: SeedRow[], filters: Filters): SeedRow[] {
  return rows.filter(row => matchesFilters(row, filters)).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

function snapshotFor(row: SeedRow): WorkflowRunState {
  return {
    runId: row.runId,
    status: row.status,
    value: {},
    context: {},
    timestamp: row.createdAt.getTime(),
  } as unknown as WorkflowRunState;
}

function toDocument(row: SeedRow): Document {
  return {
    workflow_name: row.workflowName,
    run_id: row.runId,
    ...(row.resourceId === undefined ? {} : { resourceId: row.resourceId }),
    snapshot: row.flavor === 'legacy-string' ? JSON.stringify(snapshotFor(row)) : snapshotFor(row),
    createdAt: row.createdAt,
    updatedAt: row.createdAt,
  };
}

/** The filter the store's `listWorkflowRuns()` builds for these options. */
function toQuery(filters: Filters): Document {
  const query: Document = {};
  if (filters.workflowName) query['workflow_name'] = filters.workflowName;
  if (filters.status) query['snapshot.status'] = filters.status;
  if (filters.resourceId) query['resourceId'] = filters.resourceId;
  return query;
}

interface PlanShape {
  stages: string[];
  indexNames: string[];
}

/** Every stage and index name in a plan tree, at any depth. */
function planShape(node: unknown): PlanShape {
  const stages: string[] = [];
  const indexNames: string[] = [];
  const visit = (current: unknown): void => {
    if (!current || typeof current !== 'object') return;
    const record = current as Record<string, unknown>;
    if (typeof record.stage === 'string') stages.push(record.stage);
    if (typeof record.indexName === 'string') indexNames.push(record.indexName);
    for (const value of Object.values(record)) {
      if (value && typeof value === 'object') visit(value);
    }
  };
  visit(node);
  return { stages, indexNames };
}

/** The winning plan of a `find` explain, or of an aggregate explain (`countDocuments`). */
function winningPlan(explain: Document): unknown {
  const queryPlanner = explain.queryPlanner as Document | undefined;
  if (queryPlanner?.winningPlan) return queryPlanner.winningPlan;
  const stages = (explain.stages as Document[] | undefined) ?? [];
  const cursor = stages.find(stage => stage.$cursor)?.$cursor as Document | undefined;
  return (cursor?.queryPlanner as Document | undefined)?.winningPlan;
}

/** The plan for the paginated list cursor `listWorkflowRuns()` runs. */
async function explainListPlan(
  collection: Collection<Document>,
  filters: Filters,
  { page = 0, perPage = 20 }: { page?: number; perPage?: number } = {},
): Promise<PlanShape> {
  const explain = await collection
    .find(toQuery(filters))
    .sort({ createdAt: -1 })
    .skip(page * perPage)
    .limit(perPage)
    .explain('queryPlanner');
  return planShape(winningPlan(explain));
}

/** The plan for the aggregation the driver's `countDocuments(query)` runs. */
async function explainCountPlan(collection: Collection<Document>, filters: Filters): Promise<PlanShape> {
  const pipeline = [{ $match: toQuery(filters) }, { $group: { _id: 1, n: { $sum: 1 } } }];
  const explain = (await collection.db.command({
    explain: { aggregate: collection.collectionName, pipeline, cursor: {} },
    verbosity: 'queryPlanner',
  })) as Document;
  return planShape(winningPlan(explain));
}

/** Index names on the collection, or none when it does not exist yet. */
async function indexNames(collection: Collection<Document>): Promise<string[]> {
  // NamespaceNotFound (26): no collection, so no indexes either.
  const indexes = await collection
    .indexes()
    .catch((error: { code?: number }) => (error?.code === 26 ? [] : Promise.reject(error)));
  return indexes.map(index => index.name).sort();
}

/** MongoDB caps database names at 63 bytes, so the prefix has to stay short. */
function uniqueDbName(prefix: string): string {
  return `wf_idx_${prefix}_${randomUUID().replaceAll('-', '')}`;
}

async function dropDatabase(dbName: string): Promise<void> {
  const client = new MongoClient(URI);
  try {
    await client.db(dbName).dropDatabase();
  } finally {
    await client.close();
  }
}

describe('MongoDB workflow run filter indexes', () => {
  describe('startup index creation', () => {
    it('creates the filter+createdAt compounds on a fresh database, with no standalone filter index', async () => {
      const dbName = uniqueDbName('fresh');
      const store = new MongoDBStore({ id: 'mongodb-workflows-indexes-fresh', uri: URI, dbName });
      const client = new MongoClient(URI);
      try {
        await store.init();

        const names = await indexNames(client.db(dbName).collection(TABLE_WORKFLOW_SNAPSHOT));
        expect(names).toEqual(expect.arrayContaining([...RETAINED_INDEXES, ...FILTER_INDEXES]));
        expect(names.filter(name => LEGACY_FILTER_INDEXES.includes(name))).toEqual([]);
      } finally {
        await store.close();
        await client.close();
        await dropDatabase(dbName);
      }
    });

    it('adds the compounds to an existing database that has the published layout, and re-inits safely', async () => {
      const dbName = uniqueDbName('existing');
      const rows = buildRows().slice(0, 900);
      const store = new MongoDBStore({ id: 'mongodb-workflows-indexes-existing', uri: URI, dbName });
      const client = new MongoClient(URI);
      try {
        const collection = client.db(dbName).collection(TABLE_WORKFLOW_SNAPSHOT);
        // A pre-fix database: the published six defaults exist, the compounds do not.
        for (const definition of PUBLISHED_DEFAULTS) {
          await collection.createIndex(definition.keys, definition.options);
        }
        await collection.insertMany(rows.map(toDocument));

        const workflows = (await store.getStore('workflows')) as WorkflowsStorage;
        const filters: Filters = { resourceId: 'resource-0001' };
        const before = await workflows.listWorkflowRuns({ ...filters, summary: true });

        await store.init();
        // A second domain init re-runs `createDefaultIndexes()`: it must not fail or duplicate.
        await workflows.init();

        const names = await indexNames(collection);
        expect(names).toEqual(expect.arrayContaining([...RETAINED_INDEXES, ...FILTER_INDEXES]));
        // Existing databases keep the legacy singles: adding the compounds is not a migration.
        expect(names).toEqual(expect.arrayContaining(LEGACY_FILTER_INDEXES));
        for (const index of [...FILTER_INDEXES, ...LEGACY_FILTER_INDEXES]) {
          expect(names.filter(name => name === index)).toHaveLength(1);
        }

        const expected = expectedRows(rows, filters);
        const after = await workflows.listWorkflowRuns({ ...filters, summary: true });
        expect(after.total).toBe(expected.length);
        expect(after.runs.map(run => run.runId)).toEqual(expected.map(row => row.runId));
        expect(after.runs.map(run => run.runId)).toEqual(before.runs.map(run => run.runId));
        expect(after.total).toBe(before.total);
      } finally {
        await store.close();
        await client.close();
        await dropDatabase(dbName);
      }
    });
  });

  describe('seeded database', () => {
    const rows = buildRows();
    let store: MongoDBStore;
    let client: MongoClient;
    let collection: Collection<Document>;
    let workflows: WorkflowsStorage;
    let dbName: string;

    beforeAll(async () => {
      dbName = uniqueDbName('seeded');
      store = new MongoDBStore({ id: 'mongodb-workflows-indexes-seeded', uri: URI, dbName });
      await store.init();

      client = new MongoClient(URI);
      collection = client.db(dbName).collection(TABLE_WORKFLOW_SNAPSHOT);
      await collection.insertMany(rows.filter(row => !row.publicWrite).map(toDocument), { ordered: false });

      workflows = (await store.getStore('workflows')) as WorkflowsStorage;
      // The same kind of rows through the public write path, so the read controls cover real writes.
      for (const row of rows.filter(row => row.publicWrite)) {
        await workflows.persistWorkflowSnapshot({
          workflowName: row.workflowName,
          runId: row.runId,
          resourceId: row.resourceId,
          snapshot: snapshotFor(row),
          createdAt: row.createdAt,
          updatedAt: row.createdAt,
        });
      }
    });

    afterAll(async () => {
      await store.close();
      await client.close();
      await dropDatabase(dbName);
    });

    describe('filtered list plans', () => {
      it.each([
        { name: 'resource only', filters: { resourceId: 'resource-0001' } as Filters, index: RESOURCE_INDEX },
        { name: 'status only', filters: { status: 'suspended' } as Filters, index: STATUS_INDEX },
      ])('$name filtered lists seek $index with no SORT and no COLLSCAN', async ({ filters, index }) => {
        const shape = await explainListPlan(collection, filters);

        expect(shape.indexNames).toEqual([index]);
        expect(shape.stages).not.toContain('SORT');
        expect(shape.stages).not.toContain('COLLSCAN');
      });

      it.each([
        { name: 'resource only', filters: { resourceId: 'resource-0017' } as Filters, index: RESOURCE_INDEX },
        { name: 'status only', filters: { status: 'running' } as Filters, index: STATUS_INDEX },
      ])('$name paginated lists still seek $index', async ({ filters, index }) => {
        const shape = await explainListPlan(collection, filters, { page: 2, perPage: 20 });

        expect(shape.indexNames).toEqual([index]);
        expect(shape.stages).not.toContain('SORT');
        expect(shape.stages).not.toContain('COLLSCAN');
      });

      it('a resource and status filter plans with a compound index and no COLLSCAN', async () => {
        const shape = await explainListPlan(collection, { resourceId: 'resource-0001', status: 'suspended' });

        expect(shape.indexNames.some(name => FILTER_INDEXES.includes(name))).toBe(true);
        expect(shape.stages).not.toContain('COLLSCAN');
      });
    });

    describe('filtered count plans', () => {
      it.each([
        { name: 'resource only', filters: { resourceId: 'resource-0001' } as Filters },
        { name: 'status only', filters: { status: 'suspended' } as Filters },
        { name: 'workflow and resource', filters: { workflowName: WORKFLOW, resourceId: 'resource-0001' } as Filters },
        { name: 'resource and suspended', filters: { resourceId: 'resource-0007', status: 'suspended' } as Filters },
      ])('$name counts scan an index with no COLLSCAN', async ({ filters }) => {
        const shape = await explainCountPlan(collection, filters);

        expect(shape.indexNames.length).toBeGreaterThan(0);
        expect(shape.stages).not.toContain('COLLSCAN');

        // The count the paginated read reports agrees with the seeds.
        const { total } = await workflows.listWorkflowRuns({ ...filters, page: 0, perPage: 5, summary: true });
        expect(total).toBe(expectedRows(rows, filters).length);
      });
    });

    describe('read controls', () => {
      it.each([
        { name: 'resource only', filters: { resourceId: 'resource-0001' } as Filters },
        { name: 'workflow and resource', filters: { workflowName: WORKFLOW, resourceId: 'resource-0002' } as Filters },
        { name: 'status only', filters: { status: 'suspended' } as Filters },
        { name: 'workflow and status', filters: { workflowName: WORKFLOW, status: 'running' } as Filters },
        { name: 'resource and running', filters: { resourceId: 'resource-0003', status: 'running' } as Filters },
        { name: 'resource and suspended', filters: { resourceId: 'resource-0007', status: 'suspended' } as Filters },
      ])('$name lists the same runs newest first', async ({ filters }) => {
        const expected = expectedRows(rows, filters);
        expect(expected.length).toBeGreaterThan(0);

        const { runs, total } = await workflows.listWorkflowRuns({ ...filters, summary: true });

        expect(total).toBe(expected.length);
        expect(runs.map(run => run.runId)).toEqual(expected.map(row => row.runId));
        const createdAt = runs.map(run => run.createdAt.getTime());
        expect([...createdAt].sort((a, b) => b - a)).toEqual(createdAt);
      });

      it('returns summaries with only the projected snapshot fields', async () => {
        const { runs } = await workflows.listWorkflowRuns({ resourceId: 'resource-0001', summary: true });

        expect(runs.length).toBeGreaterThan(0);
        for (const run of runs) {
          expect(Object.keys(run.snapshot as object).sort()).toEqual(['status', 'timestamp']);
        }
      });

      it('paginates newest first with a stable total and exact page windows', async () => {
        const filters: Filters = { resourceId: 'resource-0003' };
        const expected = expectedRows(rows, filters);
        const perPage = 25;
        const pages = [0, 1, 2];
        expect(expected.length).toBeGreaterThan(perPage * pages.length);

        for (const page of pages) {
          const result = await workflows.listWorkflowRuns({ ...filters, page, perPage, summary: true });
          // Each page is exactly its own window of the newest-first order: a 24/26/25 split
          // cannot satisfy a 25/25/25 expectation.
          const window = expected.slice(page * perPage, (page + 1) * perPage);

          expect(result.total).toBe(expected.length);
          expect(window).toHaveLength(perPage);
          expect(result.runs.map(run => run.runId)).toEqual(window.map(row => row.runId));
        }
      });

      it('excludes a legacy string snapshot from status filters but not resource filters', async () => {
        const legacy = rows.find(row => row.flavor === 'legacy-string' && row.resourceId === 'resource-0000')!;

        const byStatus = await workflows.listWorkflowRuns({ status: 'success', summary: true });
        expect(byStatus.runs.map(run => run.runId)).not.toContain(legacy.runId);

        const byResource = await workflows.listWorkflowRuns({ resourceId: 'resource-0000', summary: true });
        expect(byResource.runs.map(run => run.runId)).toContain(legacy.runId);
      });

      it('parses legacy string snapshots on a full read', async () => {
        const legacy = rows.find(row => row.flavor === 'legacy-string' && row.resourceId === 'resource-0000')!;

        const { runs } = await workflows.listWorkflowRuns({ resourceId: 'resource-0000', perPage: 200, page: 0 });
        const found = runs.find(run => run.runId === legacy.runId);
        expect(found).toBeDefined();
        expect((found!.snapshot as { status?: string }).status).toBe(legacy.status);
      });
    });
  });

  describe('configured index reconciliation', () => {
    const resourceCompound = { resourceId: 1, createdAt: -1 };
    const statusCompound = { 'snapshot.status': 1, createdAt: -1 };

    interface ListedIndex {
      name?: string;
      unique?: boolean;
    }

    /** Two documents that share the resource compound's key but differ in workflow and run id. */
    function resourcePair(resourceId: string): [Document, Document] {
      const snapshot = { status: 'success', value: {}, context: {}, timestamp: START };
      return [
        {
          workflow_name: 'unique-workflow-a',
          run_id: 'unique-run-a',
          resourceId,
          snapshot,
          createdAt: new Date(START),
          updatedAt: new Date(START),
        },
        {
          workflow_name: 'unique-workflow-b',
          run_id: 'unique-run-b',
          resourceId,
          snapshot,
          createdAt: new Date(START),
          updatedAt: new Date(START),
        },
      ];
    }

    /** Two documents that share the status compound's key but differ in workflow and run id. */
    function statusPair(status: string): [Document, Document] {
      const createdAt = new Date(START);
      return [
        {
          workflow_name: 'unique-workflow-a',
          run_id: 'unique-run-a',
          resourceId: 'resource-shared',
          snapshot: { status, value: {}, context: {}, timestamp: START },
          createdAt,
          updatedAt: createdAt,
        },
        {
          workflow_name: 'unique-workflow-b',
          run_id: 'unique-run-b',
          resourceId: 'resource-shared',
          snapshot: { status, value: {}, context: {}, timestamp: START },
          createdAt,
          updatedAt: createdAt,
        },
      ];
    }

    async function indexByName(collection: Collection<Document>, name: string): Promise<ListedIndex | undefined> {
      const indexes = await collection.indexes();
      return indexes.find(index => index.name === name) as ListedIndex | undefined;
    }

    /** Insert the first document, then prove a second with the same index key is rejected as a duplicate. */
    async function expectDuplicateKeyRejected(
      collection: Collection<Document>,
      [first, second]: [Document, Document],
    ): Promise<void> {
      await collection.insertOne(first);
      const rejection: { code?: number } | undefined = await collection.insertOne(second).then(
        () => undefined,
        (error: { code?: number }) => error,
      );
      expect(rejection?.code).toBe(11000);
    }

    function configuredStore(
      dbName: string,
      indexes: MongoDBIndexConfig[],
      skipDefaultIndexes?: boolean,
    ): MongoDBStore {
      return new MongoDBStore({
        id: 'mongodb-workflows-index-reconciliation',
        uri: URI,
        dbName,
        indexes,
        skipDefaultIndexes,
      });
    }

    const resourceUnique: MongoDBIndexConfig[] = [
      { collection: TABLE_WORKFLOW_SNAPSHOT, keys: resourceCompound, options: { unique: true } },
    ];
    const statusUnique: MongoDBIndexConfig[] = [
      { collection: TABLE_WORKFLOW_SNAPSHOT, keys: statusCompound, options: { unique: true } },
    ];

    it('keeps a configured unique resource compound that collides with the default', async () => {
      const dbName = uniqueDbName('unique-resource');
      const store = configuredStore(dbName, resourceUnique);
      const client = new MongoClient(URI);
      try {
        await store.init();

        const collection = client.db(dbName).collection(TABLE_WORKFLOW_SNAPSHOT);
        const compound = await indexByName(collection, RESOURCE_INDEX);

        expect(compound).toBeDefined();
        expect(compound!.unique).toBe(true);
        await expectDuplicateKeyRejected(collection, resourcePair('resource-unique-resource'));
      } finally {
        await store.close();
        await client.close();
        await dropDatabase(dbName);
      }
    });

    it('keeps a configured unique status compound that collides with the default', async () => {
      const dbName = uniqueDbName('unique-status');
      const store = configuredStore(dbName, statusUnique);
      const client = new MongoClient(URI);
      try {
        await store.init();

        const collection = client.db(dbName).collection(TABLE_WORKFLOW_SNAPSHOT);
        const compound = await indexByName(collection, STATUS_INDEX);

        expect(compound).toBeDefined();
        expect(compound!.unique).toBe(true);
        await expectDuplicateKeyRejected(collection, statusPair('suspended'));
      } finally {
        await store.close();
        await client.close();
        await dropDatabase(dbName);
      }
    });

    it('reconciles by keys even when the configured index is named differently', async () => {
      const dbName = uniqueDbName('unique-named');
      const name = 'unique_resource_created';
      const store = configuredStore(dbName, [
        { collection: TABLE_WORKFLOW_SNAPSHOT, keys: resourceCompound, options: { name, unique: true } },
      ]);
      const client = new MongoClient(URI);
      try {
        await store.init();

        const collection = client.db(dbName).collection(TABLE_WORKFLOW_SNAPSHOT);
        const configured = await indexByName(collection, name);

        expect(configured).toBeDefined();
        expect(configured!.unique).toBe(true);
        // The default it collided with was never created, under either of its names.
        expect(await indexNames(collection)).not.toContain(RESOURCE_INDEX);
        await expectDuplicateKeyRejected(collection, resourcePair('resource-unique-named'));
      } finally {
        await store.close();
        await client.close();
        await dropDatabase(dbName);
      }
    });

    it('keeps an upgraded database’s custom unique compound through two initializations', async () => {
      const dbName = uniqueDbName('upgrade-unique');
      const rows = buildRows().slice(0, 600);
      const store = configuredStore(dbName, resourceUnique);
      const client = new MongoClient(URI);
      try {
        const collection = client.db(dbName).collection(TABLE_WORKFLOW_SNAPSHOT);
        // The published layout plus a configured unique compound: the upgrade the PR must not regress.
        for (const definition of PUBLISHED_DEFAULTS) {
          await collection.createIndex(definition.keys, definition.options);
        }
        await collection.createIndex(resourceCompound, { unique: true });
        await collection.insertMany(rows.map(toDocument), { ordered: false });

        const workflows = (await store.getStore('workflows')) as WorkflowsStorage;
        await store.init();
        await workflows.init();

        expect((await indexByName(collection, RESOURCE_INDEX))?.unique).toBe(true);
        const names = await indexNames(collection);
        // Legacy singles and the compound each appear exactly once: nothing was dropped or duplicated.
        expect(names).toEqual(expect.arrayContaining(LEGACY_FILTER_INDEXES));
        expect(names.filter(entry => entry === RESOURCE_INDEX)).toHaveLength(1);

        await expectDuplicateKeyRejected(collection, resourcePair('resource-upgrade'));

        const filters: Filters = { resourceId: 'resource-0001' };
        const expected = expectedRows(rows, filters);
        const { runs, total } = await workflows.listWorkflowRuns({ ...filters, summary: true });
        expect(total).toBe(expected.length);
        expect(runs.map(run => run.runId)).toEqual(expected.map(row => row.runId));
      } finally {
        await store.close();
        await client.close();
        await dropDatabase(dbName);
      }
    });

    it('fails loudly when a non-unique compound already blocks a configured unique index', async () => {
      const dbName = uniqueDbName('blocked');
      const store = configuredStore(dbName, resourceUnique);
      const client = new MongoClient(URI);
      try {
        const collection = client.db(dbName).collection(TABLE_WORKFLOW_SNAPSHOT);
        // What a database initialized by the un-reconciled change looks like: a non-unique compound,
        // next to the standalone filter index the published layout already had.
        await collection.createIndex(resourceCompound);
        // The two standalone filter indexes the published layout had before this change.
        await collection.createIndex({ resourceId: 1 });
        await collection.createIndex({ 'snapshot.status': 1 });
        await collection.insertMany(resourcePair('resource-blocked'));

        const failure: unknown = await store.init().then(
          () => undefined,
          (error: unknown) => error,
        );

        expect(failure).toBeInstanceOf(MastraError);
        const message = (failure as Error).message;
        expect(message).toContain('MIGRATION REQUIRED');
        expect(message).toContain(TABLE_WORKFLOW_SNAPSHOT);
        expect(message).toContain(RESOURCE_INDEX);
        expect(message).toContain('unique');
        expect(message).toContain('dropIndex');

        // Nothing was dropped, deduplicated or rewritten, and the legacy single is untouched.
        const compound = await indexByName(collection, RESOURCE_INDEX);
        expect(compound).toBeDefined();
        expect(compound!.unique).toBeFalsy();
        expect(await collection.countDocuments()).toBe(2);
        expect(await indexNames(collection)).toEqual(expect.arrayContaining(LEGACY_FILTER_INDEXES));
      } finally {
        await store.close();
        await client.close();
        await dropDatabase(dbName);
      }
    });

    it('rejects an ambiguous configuration whose name belongs to another key pattern', async () => {
      const dbName = uniqueDbName('ambiguous');
      const store = configuredStore(dbName, [
        {
          collection: TABLE_WORKFLOW_SNAPSHOT,
          keys: { resourceId: 1 },
          options: { name: RESOURCE_INDEX, unique: true },
        },
      ]);
      const client = new MongoClient(URI);
      try {
        const failure: unknown = await store.init().then(
          () => undefined,
          (error: unknown) => error,
        );

        expect(failure).toBeInstanceOf(MastraError);
        expect((failure as Error).message).toContain(RESOURCE_INDEX);
        // Thrown before any index was created.
        expect(await indexNames(client.db(dbName).collection(TABLE_WORKFLOW_SNAPSHOT))).not.toContain(RESOURCE_INDEX);
      } finally {
        await store.close();
        await client.close();
        await dropDatabase(dbName);
      }
    });

    it('refuses a configured name that the database already uses for other keys', async () => {
      const dbName = uniqueDbName('name-taken');
      const name = 'shared_index_name';
      const store = configuredStore(dbName, [
        { collection: TABLE_WORKFLOW_SNAPSHOT, keys: resourceCompound, options: { name, unique: true } },
      ]);
      const client = new MongoClient(URI);
      try {
        const collection = client.db(dbName).collection(TABLE_WORKFLOW_SNAPSHOT);
        await collection.createIndex({ run_id: 1 }, { name });

        const failure: unknown = await store.init().then(
          () => undefined,
          (error: unknown) => error,
        );

        expect(failure).toBeInstanceOf(MastraError);
        expect((failure as Error).message).toContain(name);
        // The index that owned the name is left with its own keys; nothing was replaced.
        const existing = await collection.indexes();
        expect(existing.find(index => index.name === name)?.key).toEqual({ run_id: 1 });
      } finally {
        await store.close();
        await client.close();
        await dropDatabase(dbName);
      }
    });

    it('creates only the configured index when default creation is off', async () => {
      const dbName = uniqueDbName('skip-defaults');
      const store = configuredStore(dbName, resourceUnique, true);
      const client = new MongoClient(URI);
      try {
        await store.init();

        const collection = client.db(dbName).collection(TABLE_WORKFLOW_SNAPSHOT);
        expect(await indexNames(collection)).toEqual(['_id_', RESOURCE_INDEX]);
        expect((await indexByName(collection, RESOURCE_INDEX))!.unique).toBe(true);
        await expectDuplicateKeyRejected(collection, resourcePair('resource-skip-defaults'));
      } finally {
        await store.close();
        await client.close();
        await dropDatabase(dbName);
      }
    });

    it('still creates a non-colliding configured index beside the defaults', async () => {
      const dbName = uniqueDbName('non-colliding');
      const store = configuredStore(dbName, [
        { collection: TABLE_WORKFLOW_SNAPSHOT, keys: { workflow_name: 1, createdAt: -1 } },
      ]);
      const client = new MongoClient(URI);
      try {
        await store.init();

        const collection = client.db(dbName).collection(TABLE_WORKFLOW_SNAPSHOT);
        const names = await indexNames(collection);
        expect(names).toContain('workflow_name_1_createdAt_-1');
        expect(names).toEqual(expect.arrayContaining([...RETAINED_INDEXES, ...FILTER_INDEXES]));
      } finally {
        await store.close();
        await client.close();
        await dropDatabase(dbName);
      }
    });
  });
});
