// Core's shared datasets and experiments storage suites, run through the client against the stand-in
// on two real stores, plus round trips the suites don't cover.
import { createDatasetFidelityTests, createDatasetsTests, createExperimentsTests } from '@internal/storage-test-utils';
import { SchemaUpdateValidationError, SchemaValidationError } from '@mastra/core/datasets';
import { MastraError } from '@mastra/core/error';
import { MastraCompositeStore } from '@mastra/core/storage';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { BACKINGS, startBacked } from './__tests__/setup';
import { PlatformDatasetsStorageError } from './index';

// Top-level await: the suites read `storage.stores` when they're collected.
const setups = await Promise.all(
  BACKINGS.map(async name => {
    // The suites exercise tenancy columns, which the Platform refuses by contract. They run against a
    // stand-in that accepts tenancy, which also proves the client carries those fields.
    const permissive = await startBacked(name, { allowTenancy: true });
    const strict = await startBacked(name, { readOnlyToken: 'readonly' });
    const remote = permissive.client();
    Object.assign(remote.datasets, { dangerouslyClearAll: () => permissive.datasets.dangerouslyClearAll() });
    Object.assign(remote.experiments, { dangerouslyClearAll: () => permissive.experiments.dangerouslyClearAll() });
    const storage = new MastraCompositeStore({ id: `platform-${name}`, domains: remote });
    await storage.init();
    return { name, permissive, strict, remote, storage };
  }),
);
afterAll(async () => {
  await Promise.all(setups.flatMap(setup => [setup.permissive.close(), setup.strict.close()]));
});

for (const setup of setups) {
  describe(`Platform datasets storage via the stand-in (${setup.name})`, () => {
    createDatasetsTests({ storage: setup.storage });
    createExperimentsTests({ storage: setup.storage });

    describe('dataset field fidelity', () => {
      beforeEach(() => setup.permissive.clear());
      createDatasetFidelityTests(() => setup.remote.datasets);
    });

    describe('round trips', () => {
      const { strict } = setup;
      const { datasets, experiments } = strict.client();
      beforeEach(() => strict.clear());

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
        ['an undefined nested value', { a: undefined }],
        ['NaN', { a: Number.NaN }],
        ['a Date', { a: new Date() }],
      ])('rejects a non-JSON payload (%s) before sending it', async (_label, input) => {
        const ds = await datasets.createDataset({ name: 'payloads' });
        strict.standin.requests.length = 0;
        await expect(datasets.addItem({ datasetId: ds.id, input })).rejects.toMatchObject({
          id: 'DATASET_ITEM_PAYLOAD_NOT_SERIALIZABLE',
        });
        const circular: Record<string, unknown> = {};
        circular.self = circular;
        await expect(
          datasets.batchInsertItems({ datasetId: ds.id, items: [{ input: 1 }, { input: circular }] }),
        ).rejects.toMatchObject({
          id: 'DATASET_ITEM_PAYLOAD_NOT_SERIALIZABLE',
          details: { path: 'items[1].input.self' },
        });
        const item = await datasets.addItem({ datasetId: ds.id, input: 'ok' });
        await expect(
          datasets.updateItem({ id: item.id, datasetId: ds.id, metadata: { a: input.a } as never }),
        ).rejects.toMatchObject({
          id: 'DATASET_ITEM_PAYLOAD_NOT_SERIALIZABLE',
        });
        expect(strict.standin.requests.map(r => r.op)).toEqual(['datasets.addItem']);
      });

      it('throws what a local store throws: MastraError ids, plain messages, schema details, conflicts', async () => {
        const missing = await datasets.updateItem({ id: 'nope', datasetId: 'nope', input: {} }).catch(e => e);
        expect(missing).toBeInstanceOf(Error);
        expect(missing.message).toBe('Dataset not found: nope');
        await expect(datasets.createDataset({ id: '', name: 'x' })).rejects.toMatchObject({ id: 'DATASET_INVALID_ID' });
        await expect(datasets.createDataset({ id: '', name: 'x' })).rejects.toBeInstanceOf(MastraError);

        const ds = await datasets.createDataset({ name: 'schema', inputSchema: { type: 'string' } });
        const invalid = await datasets.addItem({ datasetId: ds.id, input: 42 }).catch(e => e);
        expect(invalid).toBeInstanceOf(SchemaValidationError);
        expect(invalid).toMatchObject({ name: 'SchemaValidationError', field: 'input' });
        expect(invalid.errors.length).toBeGreaterThan(0);

        await datasets.updateDataset({ id: ds.id, inputSchema: null });
        await datasets.addItem({ datasetId: ds.id, input: 42 });
        const update = await datasets.updateDataset({ id: ds.id, inputSchema: { type: 'string' } }).catch(e => e);
        expect(update).toBeInstanceOf(SchemaUpdateValidationError);
        expect(update).toMatchObject({ name: 'SchemaUpdateValidationError' });
        expect(update.failingItems).toHaveLength(1);

        await datasets.batchInsertItems({ datasetId: ds.id, items: [{ externalId: 'a', input: 1 }] });
        const conflict = await datasets
          .batchInsertItems({ datasetId: ds.id, items: [{ input: 0 }, { externalId: 'a', input: 2 }] })
          .catch(e => e);
        expect(conflict).toMatchObject({
          id: 'DATASET_ITEM_IDENTITY_CONFLICT',
          conflicts: [expect.objectContaining({ index: 1, externalId: 'a', reason: 'payload_mismatch' })],
        });
      });

      it('revives record dates on experiment writes and reads', async () => {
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

      if (setup.name === 'libsql') {
        it('stores a Date nested in an experiment result as a local SQL store does', async () => {
          const ds = await datasets.createDataset({ name: 'nested' });
          const exp = await experiments.createExperiment({
            datasetId: ds.id,
            datasetVersion: 0,
            targetType: 'agent',
            targetId: 'a',
            totalItems: 1,
          });
          const at = new Date('2025-01-02T03:04:05.678Z');
          const result = (input: { id: string }) => ({
            ...input,
            experimentId: exp.id,
            itemId: input.id,
            itemDatasetVersion: 0,
            input: 'q',
            output: { at },
            groundTruth: null,
            error: null,
            startedAt: at,
            completedAt: at,
            retryCount: 0,
          });
          await experiments.addExperimentResult(result({ id: 'remote' }));
          await strict.experiments.addExperimentResult(result({ id: 'local' }));
          const remote = await experiments.getExperimentResultById({ id: 'remote' });
          const local = await strict.experiments.getExperimentResultById({ id: 'local' });
          expect(remote!.output).toEqual({ at: at.toISOString() });
          expect(remote!.output).toEqual(local!.output);
          expect(remote!.startedAt).toEqual(at);
        });
      }

      it('refuses tenancy and types a read-only token write', async () => {
        await expect(datasets.createDataset({ name: 't', organizationId: 'o' })).rejects.toMatchObject({
          id: 'UNSUPPORTED_TENANCY_FILTERS',
        });
        const readOnly = strict.client({ accessToken: 'readonly' });
        await expect(readOnly.datasets.listDatasets({ pagination: { page: 0, perPage: 1 } })).resolves.toBeTruthy();
        const forbidden = await readOnly.datasets.createDataset({ name: 'ro' }).catch(e => e);
        expect(forbidden).toBeInstanceOf(PlatformDatasetsStorageError);
        expect(forbidden).toMatchObject({
          id: 'DATASETS_STORAGE_FORBIDDEN',
          status: 403,
          operation: 'datasets.createDataset',
        });
        expect(forbidden.message).toContain('datasets:write');
      });

      it('keeps init a no-op and refuses dangerouslyClearAll', async () => {
        await expect(datasets.init()).resolves.toBeUndefined();
        await expect(experiments.dangerouslyClearAll()).rejects.toThrow('the Platform owns this data');
        expect(strict.standin.requests).toEqual([]);
      });
    });
  });
}
