import { randomUUID } from 'node:crypto';
import { createDatasetSnapshot, datasetSnapshotContentSchema, parseDatasetSnapshot } from '@mastra/core/datasets';
import { DatasetsInMemory, InMemoryDB } from '@mastra/core/storage';
import type { DatasetsStorage } from '@mastra/core/storage';
import { expect, it } from 'vitest';

const jsonValues = [
  null,
  false,
  0,
  '',
  'null',
  'false',
  '42',
  '[]',
  '{"x":1}',
  '"quoted"',
  'hello 🌎 漢字',
  Number.MAX_SAFE_INTEGER,
  9007199254740994,
  1e20,
  1e100,
  1e308,
  5e-324,
  0.12345678901234568,
  [],
  {},
  { nested: [null, false, 0, ''] },
  { nested: [9007199254740994, 1e20, 1e100, 5e-324, 0.12345678901234568, 'hello 🌎 漢字'] },
  { 'a.b': 1, $field: 2, nested: { $numberLong: '123' } },
  JSON.parse('{"__proto__":{"authored":true}}'),
];

export function createDatasetFidelityTests(getStorage: () => DatasetsStorage) {
  it('returns the same optional configuration after creation, lookup, and listing', async () => {
    const storage = getStorage();
    const dataset = await storage.createDataset({ name: 'empty' });
    for (const record of [
      dataset,
      await storage.getDatasetById({ id: dataset.id }),
      (await storage.listDatasets({ pagination: { page: 0, perPage: false } })).datasets.find(
        row => row.id === dataset.id,
      ),
    ]) {
      for (const key of [
        'description',
        'inputSchema',
        'groundTruthSchema',
        'requestContextSchema',
        'tags',
        'targetType',
        'targetIds',
        'scorerIds',
      ] as const) {
        expect(record).not.toBeNull();
        expect(record).toBeDefined();
        expect(record?.[key], key).toBeUndefined();
        expect(JSON.parse(JSON.stringify(record))).not.toHaveProperty(key);
      }
    }
  });

  it('keeps empty configuration values and treats null configuration updates as clears', async () => {
    const storage = getStorage();
    const dataset = await storage.createDataset({
      name: 'config',
      description: '',
      metadata: {},
      inputSchema: {},
      groundTruthSchema: {},
      requestContextSchema: {},
      targetType: 'agent',
      targetIds: [],
      scorerIds: [],
    });
    const empty = await storage.updateDataset({ id: dataset.id, tags: [] });
    expect(await storage.getDatasetById({ id: dataset.id })).toEqual(empty);
    expect(empty).toMatchObject({
      description: '',
      metadata: {},
      inputSchema: {},
      groundTruthSchema: {},
      requestContextSchema: {},
      tags: [],
      targetType: 'agent',
      targetIds: [],
      scorerIds: [],
    });
    const cleared = await storage.updateDataset({
      id: dataset.id,
      inputSchema: null,
      groundTruthSchema: null,
      requestContextSchema: null,
      tags: null,
      targetType: null,
      targetIds: null,
      scorerIds: null,
    });
    expect(await storage.getDatasetById({ id: dataset.id })).toEqual(cleared);
    for (const key of [
      'inputSchema',
      'groundTruthSchema',
      'requestContextSchema',
      'tags',
      'targetType',
      'targetIds',
      'scorerIds',
    ] as const) {
      expect(cleared[key], key).toBeUndefined();
      expect(JSON.parse(JSON.stringify(cleared))).not.toHaveProperty(key);
    }
    const unchanged = await storage.updateDataset({ id: dataset.id, name: 'renamed' });
    expect(unchanged.description).toBe('');
    expect(unchanged.metadata).toEqual({});
    expect(await storage.getDatasetById({ id: dataset.id })).toEqual(unchanged);
  });

  it.each(jsonValues.map(value => ({ value })))(
    'preserves authored JSON value $value across writes and historical reads',
    async ({ value }) => {
      const storage = getStorage();
      const dataset = await storage.createDataset({ name: 'values' });
      const payload = {
        externalId: 'case',
        input: value,
        groundTruth: value,
        expectedTrajectory: value,
        toolMocks: [],
        scorerIds: [],
        requestContext: {},
        metadata: {},
        source: { type: 'json' as const },
      };
      const item = await storage.addItem({ datasetId: dataset.id, ...payload });
      expect(item).toMatchObject(payload);
      expect(await storage.getItemById({ id: item.id })).toEqual(item);
      expect((await storage.batchInsertItems({ datasetId: dataset.id, items: [payload] }))[0]).toEqual(item);
      const updated = await storage.updateItem({ id: item.id, datasetId: dataset.id, metadata: { edited: true } });
      expect(updated).toMatchObject({ ...payload, metadata: { edited: true } });
      expect(await storage.getItemById({ id: item.id })).toEqual(updated);
      expect(await storage.getItemById({ id: item.id, datasetVersion: item.datasetVersion })).toEqual(item);
      expect(await storage.getItemsByVersion({ datasetId: dataset.id, version: item.datasetVersion })).toEqual([item]);
      const listed = await storage.listItems({ datasetId: dataset.id, pagination: { page: 0, perPage: false } });
      expect(listed.items).toEqual([updated]);
      await storage.deleteItem({ id: item.id, datasetId: dataset.id });
      const history = await storage.getItemHistory(item.id);
      expect(history).toHaveLength(3);
      for (const row of history)
        expect(row).toMatchObject({ input: value, groundTruth: value, expectedTrajectory: value });

      const [batched] = await storage.batchInsertItems({
        datasetId: dataset.id,
        items: [{ ...payload, externalId: 'batch-delete' }],
      });
      await storage.batchDeleteItems({ datasetId: dataset.id, itemIds: [batched!.id] });
      const batchHistory = await storage.getItemHistory(batched!.id);
      expect(batchHistory).toHaveLength(2);
      expect(batchHistory[0]?.isDeleted).toBe(true);
      for (const row of batchHistory)
        expect(row).toMatchObject({ input: value, groundTruth: value, expectedTrajectory: value });
    },
  );

  it.each(['omitted', 'null'] as const)(
    'retains the original %s representation on equivalent externalId retries',
    async representation => {
      const storage = getStorage();
      const dataset = await storage.createDataset({ name: 'replay' });
      const originalFields = representation === 'null' ? { groundTruth: null, expectedTrajectory: null } : {};
      const retryFields = representation === 'null' ? {} : { groundTruth: null, expectedTrajectory: null };
      const original = await storage.addItem({
        datasetId: dataset.id,
        externalId: 'same',
        input: 'x',
        ...originalFields,
      });
      const retry = { datasetId: dataset.id, externalId: 'same', input: 'x', ...retryFields };
      expect(await storage.addItem(retry)).toEqual(original);
      expect(await storage.batchInsertItems({ datasetId: dataset.id, items: [retry] })).toEqual([original]);
      expect(await storage.getItemById({ id: original.id })).toEqual(original);
      expect(await storage.getItemHistory(original.id)).toHaveLength(1);
      expect((await storage.getDatasetById({ id: dataset.id }))?.version).toBe(original.datasetVersion);
      const updated = await storage.updateItem({
        datasetId: dataset.id,
        id: original.id,
        groundTruth: null,
        expectedTrajectory: null,
      });
      expect(updated.groundTruth).toBeNull();
      expect(updated.expectedTrajectory).toBeNull();
    },
  );

  it('round-trips artifact JSON fields from memory through the adapter and back', async () => {
    const source = new DatasetsInMemory({ db: new InMemoryDB() });
    const destination = getStorage();
    const returned = new DatasetsInMemory({ db: new InMemoryDB() });
    const original = await source.createDataset({ name: 'round-trip', description: '', metadata: {} });
    const payloads = jsonValues.map((value, index) => ({
      externalId: String(index),
      input: value,
      groundTruth: value,
      expectedTrajectory: value,
    }));
    await source.batchInsertItems({ datasetId: original.id, items: payloads });
    let currentStorage: DatasetsStorage = source;
    let currentId = original.id;
    for (const target of [destination, returned]) {
      const record = await currentStorage.getDatasetById({ id: currentId });
      if (!record) throw new Error('Missing round-trip dataset');
      const { items } = await currentStorage.listItems({
        datasetId: currentId,
        pagination: { page: 0, perPage: false },
      });
      const snapshot = parseDatasetSnapshot(
        JSON.stringify(
          createDatasetSnapshot(
            datasetSnapshotContentSchema.parse({
              formatVersion: 1,
              datasetIdentity: randomUUID(),
              configuration: { name: record.name, description: record.description, metadata: record.metadata },
              items: items.map(({ externalId, input, groundTruth, expectedTrajectory, createdAt, updatedAt }) => ({
                itemIdentity: randomUUID(),
                createdAt: createdAt.toISOString(),
                updatedAt: updatedAt.toISOString(),
                payload: { externalId, input, groundTruth, expectedTrajectory },
              })),
              provenance: {
                exportedAt: new Date().toISOString(),
                sourceDatasetId: record.id,
                itemVersion: record.version,
                configurationBasis: 'export-time',
              },
            }),
          ),
        ),
      );
      expect(snapshot.configuration).toEqual({ name: 'round-trip', description: '', metadata: {} });
      expect(snapshot.items.map(item => item.payload)).toEqual(expect.arrayContaining(payloads));
      expect(snapshot.items).toHaveLength(payloads.length);
      expect(snapshot.items.map(({ createdAt, updatedAt }) => ({ createdAt, updatedAt }))).toEqual(
        items.map(item => ({ createdAt: item.createdAt.toISOString(), updatedAt: item.updatedAt.toISOString() })),
      );
      // This probes JSON field fidelity through ordinary CRUD, not timestamp-preserving snapshot import.
      const created = await target.createDataset({
        name: snapshot.configuration.name,
        description: snapshot.configuration.description ?? undefined,
        metadata: snapshot.configuration.metadata ?? undefined,
      });
      await target.batchInsertItems({
        datasetId: created.id,
        items: snapshot.items.map(({ payload: { externalId, input, groundTruth, expectedTrajectory } }) => ({
          externalId: externalId ?? undefined,
          input,
          groundTruth,
          expectedTrajectory,
        })),
      });
      const reread = await target.listItems({ datasetId: created.id, pagination: { page: 0, perPage: false } });
      expect(
        reread.items.map(({ externalId, input, groundTruth, expectedTrajectory }) => ({
          externalId,
          input,
          groundTruth,
          expectedTrajectory,
        })),
      ).toEqual(expect.arrayContaining(payloads));
      expect(reread.items).toHaveLength(payloads.length);
      currentStorage = target;
      currentId = created.id;
    }
  });

  it('distinguishes absent JSON fields from explicit null while retaining scorer clear semantics', async () => {
    const storage = getStorage();
    const dataset = await storage.createDataset({ name: 'optional' });
    const item = await storage.addItem({ datasetId: dataset.id, input: 'case' });
    const read = await storage.getItemById({ id: item.id });
    expect(read).toEqual(item);
    expect(read?.groundTruth).toBeUndefined();
    expect(read?.expectedTrajectory).toBeUndefined();
    const updated = await storage.updateItem({
      id: item.id,
      datasetId: dataset.id,
      input: null,
      groundTruth: null,
      expectedTrajectory: null,
      scorerIds: [],
    });
    expect(await storage.getItemById({ id: item.id })).toEqual(updated);
    expect(updated).toMatchObject({ groundTruth: null, expectedTrajectory: null, scorerIds: [] });
    const cleared = await storage.updateItem({ id: item.id, datasetId: dataset.id, scorerIds: null });
    expect(cleared.scorerIds).toBeUndefined();
    expect(cleared.groundTruth).toBeNull();
    expect(cleared.expectedTrajectory).toBeNull();
    expect(await storage.getItemById({ id: item.id })).toEqual(cleared);
    await storage.batchDeleteItems({ datasetId: dataset.id, itemIds: [item.id] });
    expect((await storage.getItemHistory(item.id))[0]).toMatchObject({
      isDeleted: true,
      input: null,
      groundTruth: null,
      expectedTrajectory: null,
    });
  });

  it('rejects an update whose expectedItemVersion is stale without writing anything', async () => {
    const storage = getStorage();
    const dataset = await storage.createDataset({ name: 'cas' });
    const item = await storage.addItem({ datasetId: dataset.id, input: 'q1', groundTruth: 'a1' });
    expect(item.datasetVersion).toBe(1);

    const unconditional = await storage.updateItem({ id: item.id, datasetId: dataset.id, input: 'q2' });
    expect(unconditional.datasetVersion).toBe(2);
    expect(JSON.parse(JSON.stringify(unconditional))).not.toHaveProperty('expectedItemVersion');

    const matched = await storage.updateItem({
      id: item.id,
      datasetId: dataset.id,
      groundTruth: 'a2',
      expectedItemVersion: unconditional.datasetVersion,
    });
    expect(matched.datasetVersion).toBe(3);
    expect(matched).toMatchObject({ input: 'q2', groundTruth: 'a2' });

    const before = await storage.getItemById({ id: item.id });
    const versionsBefore = await storage.listDatasetVersions({
      datasetId: dataset.id,
      pagination: { page: 0, perPage: false },
    });
    await expect(
      storage.updateItem({ id: item.id, datasetId: dataset.id, input: 'q3', expectedItemVersion: 1 }),
    ).rejects.toMatchObject({
      id: 'DATASET_ITEM_VERSION_CONFLICT',
      domain: 'STORAGE',
      category: 'USER',
      details: { datasetId: dataset.id, itemId: item.id, expectedItemVersion: 1, actualItemVersion: 3 },
    });
    expect(await storage.getItemById({ id: item.id })).toEqual(before);
    expect((await storage.getDatasetById({ id: dataset.id }))?.version).toBe(3);
    expect(await storage.getItemHistory(item.id)).toHaveLength(3);
    expect(
      await storage.listDatasetVersions({ datasetId: dataset.id, pagination: { page: 0, perPage: false } }),
    ).toEqual(versionsBefore);
  });

  it('applies the expectedItemVersion precondition to updates that carry no mutable fields', async () => {
    const storage = getStorage();
    const dataset = await storage.createDataset({ name: 'cas-no-fields' });
    const item = await storage.addItem({ datasetId: dataset.id, input: 'q1' });
    const current = await storage.getItemById({ id: item.id });
    expect(current).toEqual(item);

    const matching = await storage.updateItem({
      id: item.id,
      datasetId: dataset.id,
      expectedItemVersion: current!.datasetVersion,
    });
    expect(matching).toMatchObject({ input: 'q1' });
    expect(JSON.parse(JSON.stringify(matching))).not.toHaveProperty('expectedItemVersion');

    const settled = await storage.getItemById({ id: item.id });
    const historyBeforeStale = await storage.getItemHistory(item.id);
    await expect(
      storage.updateItem({ id: item.id, datasetId: dataset.id, expectedItemVersion: settled!.datasetVersion + 1 }),
    ).rejects.toMatchObject({ id: 'DATASET_ITEM_VERSION_CONFLICT' });
    expect(await storage.getItemById({ id: item.id })).toEqual(settled);
    expect((await storage.getDatasetById({ id: dataset.id }))?.version).toBe(settled!.datasetVersion);
    expect(await storage.getItemHistory(item.id)).toEqual(historyBeforeStale);
  });

  it('scopes the expectedItemVersion precondition to the item it is sent for', async () => {
    const storage = getStorage();
    const dataset = await storage.createDataset({ name: 'cas-scoped' });
    const first = await storage.addItem({ datasetId: dataset.id, input: 'a1' });
    const second = await storage.addItem({ datasetId: dataset.id, input: 'b1' });

    await storage.updateItem({ id: second.id, datasetId: dataset.id, input: 'b2' });

    const updated = await storage.updateItem({
      id: first.id,
      datasetId: dataset.id,
      input: 'a2',
      expectedItemVersion: first.datasetVersion,
    });
    expect(updated).toMatchObject({ input: 'a2' });
    expect(await storage.getItemById({ id: second.id })).toMatchObject({ input: 'b2' });
  });

  it('lets exactly one of two writers holding the same item version commit', async () => {
    const storage = getStorage();
    const dataset = await storage.createDataset({ name: 'cas-race' });
    const item = await storage.addItem({ datasetId: dataset.id, input: 'q1' });
    const expected = item.datasetVersion;

    const results = await Promise.allSettled([
      storage.updateItem({ id: item.id, datasetId: dataset.id, input: 'q2', expectedItemVersion: expected }),
      storage.updateItem({ id: item.id, datasetId: dataset.id, groundTruth: 'a2', expectedItemVersion: expected }),
    ]);
    const fulfilled = results.filter(result => result.status === 'fulfilled');
    const rejected = results.filter(result => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ id: 'DATASET_ITEM_VERSION_CONFLICT' });

    const current = await storage.getItemById({ id: item.id });
    const inputWriterWon = current?.input === 'q2' && current?.groundTruth === undefined;
    const groundTruthWriterWon = current?.input === 'q1' && current?.groundTruth === 'a2';
    expect(inputWriterWon || groundTruthWriterWon).toBe(true);
    expect(current?.datasetVersion).toBe(expected + 1);
    expect((await storage.getDatasetById({ id: dataset.id }))?.version).toBe(expected + 1);
    expect(await storage.getItemHistory(item.id)).toHaveLength(2);
  });
}
