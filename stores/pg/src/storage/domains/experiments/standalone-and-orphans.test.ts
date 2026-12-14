import type { ExperimentsStorage } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgresStore } from '../..';
import { connectionString } from '../../test-utils';
import { DatasetsPG } from '../datasets';
import { ExperimentsPG } from '.';

const result = (experimentId: string, itemId: string) => ({
  experimentId,
  itemId,
  itemDatasetVersion: null,
  input: { question: 'q' },
  output: { answer: 'a' },
  groundTruth: null,
  error: null,
  startedAt: new Date(),
  completedAt: new Date(),
  retryCount: 0,
});

const experimentWithoutDataset = (experiments: ExperimentsStorage) =>
  experiments.createExperiment({
    datasetId: null,
    datasetVersion: null,
    targetType: 'agent',
    targetId: 'agent-1',
    totalItems: 2,
  });

describe.each([
  { mode: 'pipelined', pipeline: true },
  { mode: 'plain', pipeline: false },
])('experiment result writes on a $mode pool', ({ mode, pipeline }) => {
  describe('with only ExperimentsPG initialized', () => {
    const schemaName = `experiments_standalone_${mode}_${Date.now()}`;
    const pool = new Pool({ connectionString, pipeline });
    const experiments = new ExperimentsPG({ pool, schemaName });

    beforeAll(async () => {
      await pool.query(`CREATE SCHEMA "${schemaName}"`);
      await experiments.init();
    });

    afterAll(async () => {
      try {
        await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      } finally {
        await pool.end();
      }
    });

    it('has no dataset tables', async () => {
      const { rows } = await pool.query(`SELECT to_regclass($1) AS datasets, to_regclass($2) AS items`, [
        `"${schemaName}".mastra_datasets`,
        `"${schemaName}".mastra_dataset_items`,
      ]);
      expect(rows[0]).toEqual({ datasets: null, items: null });
    });

    it('adds, upserts and reviews results of an experiment without a dataset', async () => {
      const experiment = await experimentWithoutDataset(experiments);

      const added = await experiments.addExperimentResult(result(experiment.id, 'item-1'));
      expect(added).toMatchObject({ itemId: 'item-1', input: { question: 'q' }, output: { answer: 'a' } });

      const inserted = await experiments.upsertExperimentResult(result(experiment.id, 'item-2'));
      const updated = await experiments.upsertExperimentResult({
        ...result(experiment.id, 'item-2'),
        output: { answer: 'again' },
      });
      expect(updated.id).toBe(inserted.id);
      expect(updated.output).toEqual({ answer: 'again' });

      const reviewed = await experiments.updateExperimentResult({
        id: added.id,
        status: 'reviewed',
        comment: 'looks right',
      });
      expect(reviewed).toMatchObject({ status: 'reviewed', comment: 'looks right', output: { answer: 'a' } });

      const again = await experiments.addExperimentResult(result(experiment.id, 'item-3'));
      expect(again.output).toEqual({ answer: 'a' });

      const { pagination } = await experiments.listExperimentResults({
        experimentId: experiment.id,
        pagination: { page: 0, perPage: 0 },
      });
      expect(pagination.total).toBe(3);
    });

    it('scrubs results of a purged item once dataset storage is initialized on the schema later', async () => {
      // Earlier cases left this adapter knowing the schema had no dataset tables.
      const datasets = new DatasetsPG({ pool, schemaName });
      await datasets.init();
      const dataset = await datasets.createDataset({ name: 'added later' });
      const item = await datasets.addItem({ datasetId: dataset.id, input: { patient: 'Alice' } });
      const experiment = await experiments.createExperiment({
        datasetId: dataset.id,
        datasetVersion: item.datasetVersion,
        targetType: 'agent',
        targetId: 'agent-1',
        totalItems: 1,
      });
      await datasets.purgeItem({ id: item.id, datasetId: dataset.id });

      const added = await experiments.addExperimentResult(result(experiment.id, item.id));
      const upserted = await experiments.upsertExperimentResult({ ...result(experiment.id, item.id), attempt: 1 });

      for (const written of [added, upserted]) {
        expect(written).toMatchObject({ input: null, output: null });
        expect(written.metadata).toMatchObject({ __purged: true });
      }
    });
  });

  describe('with the full store', () => {
    const schemaName = `experiments_orphans_${mode}_${Date.now()}`;
    const pool = new Pool({ connectionString, pipeline });
    const store = new PostgresStore({ id: `experiments-orphans-${mode}`, pool, schemaName });
    let experiments: ExperimentsStorage;

    beforeAll(async () => {
      await store.init();
      experiments = (await store.getStore('experiments'))!;
    });

    afterAll(async () => {
      try {
        await store.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      } finally {
        await store.close();
        await pool.end();
      }
    });

    it('rejects a review update of a result whose experiment is gone, leaving the row alone', async () => {
      const experiment = await experimentWithoutDataset(experiments);
      const orphan = await experiments.addExperimentResult(result(experiment.id, 'item-1'));
      await store.db.none(`DELETE FROM "${schemaName}"."mastra_experiments" WHERE "id" = $1`, [experiment.id]);

      await expect(experiments.updateExperimentResult({ id: orphan.id, status: 'reviewed' })).rejects.toMatchObject({
        id: 'MASTRA_STORAGE_PG_UPDATE_EXPERIMENT_RESULT_NOT_FOUND',
      });
      const row = await store.db.one(
        `SELECT "status" FROM "${schemaName}"."mastra_experiment_results" WHERE "id" = $1`,
        [orphan.id],
      );
      expect(row.status).toBeNull();
    });

    it('reviews a result of an experiment without a dataset', async () => {
      const experiment = await experimentWithoutDataset(experiments);
      const added = await experiments.addExperimentResult(result(experiment.id, 'item-1'));

      const reviewed = await experiments.updateExperimentResult({ id: added.id, status: 'reviewed', tags: ['ok'] });

      expect(reviewed).toMatchObject({ id: added.id, status: 'reviewed', tags: ['ok'] });
    });
  });
});
