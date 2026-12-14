// SPIKE: core's shared datasets/experiments storage suites, run through the remote client against the
// stand-in (InMemory and LibSQL backings), plus round-trip cases the suites don't cover.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatasetFidelityTests } from '@internal/storage-test-utils';
import { MastraError } from '@mastra/core/error';
import { InMemoryStore, MastraCompositeStore } from '@mastra/core/storage';
import type { DatasetsStorage, ExperimentsStorage } from '@mastra/core/storage';
import { LibSQLStore } from '@mastra/libsql';
// @internal/storage-test-utils only exports `.`, which re-exports the fidelity suite but not these two; reach into source.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDatasetsTests } from '../../../../stores/_test-utils/src/domains/datasets';
import { createExperimentsTests } from '../../../../stores/_test-utils/src/domains/experiments';
import { createRemoteDatasetsStorage } from './remote-storage';
import { startStandin } from './remote-storage.standin';

const directory = mkdtempSync(join(tmpdir(), 'remote-datasets-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const backings = {
  'in-memory': () => new InMemoryStore(),
  libsql: () => new LibSQLStore({ id: 'standin-libsql', url: `file:${join(directory, 'standin.db')}` }),
};

// Top-level await so the suites (which read `storage.stores` at collection time) see a ready store.
const setups = await Promise.all(
  Object.entries(backings).map(async ([name, create]) => {
    const backing = create();
    await backing.init();
    // The suites exercise tenancy columns, which the Platform rejects by contract: run them against a stand-in
    // that accepts tenancy (to prove the transport carries it), and the contract checks against a strict one.
    const standin = await startStandin({ storage: backing, allowTenancy: true });
    const strictStandin = await startStandin({ storage: backing, readOnlyToken: 'readonly' });
    const remote = createRemoteDatasetsStorage({ apiUrl: standin.url, projectId: 'p1', accessToken: 'full' });
    const strict = createRemoteDatasetsStorage({ apiUrl: strictStandin.url, projectId: 'p1', accessToken: 'full' });
    const readOnly = createRemoteDatasetsStorage({
      apiUrl: strictStandin.url,
      projectId: 'p1',
      accessToken: 'readonly',
    });
    // The suites clear between tests; the Platform never accepts that over the wire, so the test clears the backing.
    const backingDatasets = (await backing.getStore('datasets'))!;
    const backingExperiments = (await backing.getStore('experiments'))!;
    Object.assign(remote.datasets, { dangerouslyClearAll: () => backingDatasets.dangerouslyClearAll() });
    Object.assign(remote.experiments, { dangerouslyClearAll: () => backingExperiments.dangerouslyClearAll() });
    const storage = new MastraCompositeStore({
      id: `remote-${name}`,
      domains: { datasets: remote.datasets, experiments: remote.experiments },
    });
    await storage.init();
    return { name, standins: [standin, strictStandin], storage, remote, strict, readOnly, backingDatasets };
  }),
);
afterAll(async () => {
  await Promise.all(setups.flatMap(s => s.standins.map(standin => standin.close())));
});

for (const setup of setups) {
  describe(`remote datasets storage via stand-in (${setup.name})`, () => {
    createDatasetsTests({ storage: setup.storage });
    createExperimentsTests({ storage: setup.storage });

    describe('dataset field fidelity', () => {
      beforeEach(() => setup.backingDatasets.dangerouslyClearAll());
      createDatasetFidelityTests(() => setup.remote.datasets);
    });

    describe('transport round-trips', () => {
      let datasets: DatasetsStorage;
      let experiments: ExperimentsStorage;
      beforeAll(() => {
        datasets = setup.strict.datasets;
        experiments = setup.strict.experiments;
      });
      beforeEach(() => setup.backingDatasets.dangerouslyClearAll());

      it('keeps user JSON that looks like a date marker as plain JSON', async () => {
        const ds = await datasets.createDataset({ name: 'markers' });
        const marker = { __date: '2024-01-01T00:00:00.000Z' };
        const item = await datasets.addItem({
          datasetId: ds.id,
          input: { createdAt: marker, nested: [marker] },
          groundTruth: marker,
          metadata: { startedAt: marker },
        });
        const read = await datasets.getItemById({ id: item.id });
        for (const record of [item, read!]) {
          expect(record.createdAt).toBeInstanceOf(Date);
          expect(record.groundTruth).toEqual(marker);
          expect(record.input).toEqual({ createdAt: marker, nested: [marker] });
          expect(record.metadata).toEqual({ startedAt: marker });
        }
        const listed = await datasets.listItems({ datasetId: ds.id, pagination: { page: 0, perPage: 10 } });
        expect(listed.items[0]!.createdAt).toBeInstanceOf(Date);
        expect(listed.items[0]!.groundTruth).toEqual(marker);
      });

      it.each([
        ['undefined nested value', { a: undefined }],
        ['NaN', { a: Number.NaN }],
        ['Date instance', { a: new Date() }],
      ])('rejects a non-JSON payload (%s) before sending', async (_label, input) => {
        const ds = await datasets.createDataset({ name: 'payloads' });
        await expect(datasets.addItem({ datasetId: ds.id, input })).rejects.toMatchObject({
          id: 'DATASET_ITEM_PAYLOAD_NOT_SERIALIZABLE',
        });
        const circular: Record<string, unknown> = {};
        circular.self = circular;
        await expect(
          datasets.batchInsertItems({ datasetId: ds.id, items: [{ input: circular }] }),
        ).rejects.toMatchObject({ id: 'DATASET_ITEM_PAYLOAD_NOT_SERIALIZABLE' });
      });

      it('preserves store errors: MastraError ids, plain messages, schema validation details', async () => {
        await expect(datasets.updateItem({ id: 'nope', datasetId: 'nope', input: {} })).rejects.toThrow(
          'Dataset not found: nope',
        );
        await expect(datasets.createDataset({ id: '', name: 'x' })).rejects.toBeInstanceOf(MastraError);

        const ds = await datasets.createDataset({ name: 'schema', inputSchema: { type: 'string' } });
        const error = await datasets.addItem({ datasetId: ds.id, input: 42 }).catch(e => e);
        expect(error).toMatchObject({ name: 'SchemaValidationError', field: 'input', status: 400 });
        expect(error.errors.length).toBeGreaterThan(0);

        await datasets.updateDataset({ id: ds.id, inputSchema: null });
        await datasets.addItem({ datasetId: ds.id, input: 42 });
        const update = await datasets.updateDataset({ id: ds.id, inputSchema: { type: 'string' } }).catch(e => e);
        expect(update).toMatchObject({ name: 'SchemaUpdateValidationError', status: 400 });
        expect(update.failingItems).toHaveLength(1);
      });

      it('revives dates sent on experiment writes and returned on reads', async () => {
        const ds = await datasets.createDataset({ name: 'dates' });
        const exp = await experiments.createExperiment({
          datasetId: ds.id,
          datasetVersion: 0,
          targetType: 'agent',
          targetId: 'a',
          totalItems: 0,
        });
        const startedAt = new Date('2025-01-02T03:04:05.678Z');
        await experiments.updateExperiment({ id: exp.id, status: 'running', startedAt });
        const read = await experiments.getExperimentById({ id: exp.id });
        expect(read!.startedAt).toEqual(startedAt);
        const listed = await experiments.listExperiments({ pagination: { page: 0, perPage: 10 } });
        expect(listed.experiments[0]!.createdAt).toBeInstanceOf(Date);
      });

      it('rejects tenancy and enforces read-only tokens', async () => {
        await expect(datasets.createDataset({ name: 't', organizationId: 'o' })).rejects.toMatchObject({
          id: 'UNSUPPORTED_TENANCY_FILTERS',
        });
        await expect(
          setup.readOnly.datasets.listDatasets({ pagination: { page: 0, perPage: 1 } }),
        ).resolves.toBeTruthy();
        await expect(setup.readOnly.datasets.createDataset({ name: 'ro' })).rejects.toMatchObject({ status: 403 });
      });
    });
  });
}
