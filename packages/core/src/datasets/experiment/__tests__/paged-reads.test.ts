/**
 * The experiment runner reads a dataset version's items in bounded pages, so a remote store (one
 * HTTP request per storage call) never has to return a whole dataset in one response. Comparisons
 * read each experiment's results in one call: results can move in their order while being read.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { InMemoryStore } from '../../../storage';
import type { ListDatasetItemsInput } from '../../../storage/types';
import { createStep, createWorkflow } from '../../../workflows';
import { EXPERIMENT_READ_PAGE_SIZE } from '../paged-reads';
import { EXPERIMENT_WORKFLOW_ID } from '../workflow';

const ITEMS = 600;
const TextInput = z.object({ text: z.string() });

const echoTarget = createWorkflow({ id: 'echo-target', inputSchema: TextInput, outputSchema: TextInput })
  .then(
    createStep({
      id: 'echo',
      inputSchema: TextInput,
      outputSchema: TextInput,
      execute: async ({ inputData }) => inputData,
    }),
  )
  .commit();

const started: Mastra[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  const mastras = started.splice(0);
  await Promise.all(mastras.map(mastra => mastra.stopWorkers()));
  for (const mastra of mastras) mastra.__unregisterHooks();
});

async function setup() {
  const storage = new InMemoryStore();
  const mastra = new Mastra({
    workflows: { 'echo-target': echoTarget },
    storage,
    pubsub: new EventEmitterPubSub(),
    logger: false,
  });
  await mastra.startWorkers();
  started.push(mastra);

  const dataset = await mastra.datasets.create({ name: `paged-${randomUUID()}` });
  await dataset.addItems({ items: Array.from({ length: ITEMS }, (_, i) => ({ input: { text: `item ${i}` } })) });
  const datasets = (await storage.getStore('datasets'))!;
  const experiments = (await storage.getStore('experiments'))!;
  const { version } = (await datasets.getDatasetById({ id: dataset.id }))!;
  const expectedOrder = (await datasets.getItemsByVersion({ datasetId: dataset.id, version })).map(item => item.id);

  // The in-memory `listItems` is built on `getItemsByVersion`; only calls from outside it count.
  const listItemsImpl = datasets.listItems.bind(datasets);
  const getItemsByVersionImpl = datasets.getItemsByVersion.bind(datasets);
  let insideListItems = 0;
  const direct = { getItemsByVersion: 0 };
  const listItems = vi.spyOn(datasets, 'listItems').mockImplementation(async args => {
    insideListItems++;
    try {
      return await listItemsImpl(args);
    } finally {
      insideListItems--;
    }
  });
  vi.spyOn(datasets, 'getItemsByVersion').mockImplementation(args => {
    if (insideListItems === 0) direct.getItemsByVersion++;
    return getItemsByVersionImpl(args);
  });

  return {
    mastra,
    storage,
    dataset,
    experiments,
    expectedOrder,
    listItems,
    direct,
    listResults: vi.spyOn(experiments, 'listExperimentResults'),
  };
}

async function waitForExperiment(storage: InMemoryStore, experimentId: string, timeoutMs = 30_000) {
  const experiments = (await storage.getStore('experiments'))!;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const experiment = await experiments.getExperimentById({ id: experimentId });
    if (experiment?.status === 'completed' || experiment?.status === 'failed') return experiment;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`experiment ${experimentId} did not finish within ${timeoutMs}ms`);
}

/** Every item page read at a version for this dataset, as `[page, perPage]` (item counts excluded). */
const pagesOf = (spy: { mock: { calls: [ListDatasetItemsInput][] } }, datasetId: string) =>
  spy.mock.calls
    .map(([args]) => args)
    .filter(args => args.datasetId === datasetId && args.version !== undefined && args.pagination.perPage !== 0)
    .map(args => [args.pagination.page, args.pagination.perPage]);

describe('paged experiment reads', () => {
  it('the in-process runner reads the dataset version in pages, in item order', async () => {
    const { dataset, expectedOrder, listItems, direct } = await setup();

    const summary = await dataset.startExperiment({
      targetType: 'workflow',
      targetId: 'echo-target',
      scorers: [],
      maxConcurrency: 20,
    });

    expect(summary).toMatchObject({ status: 'completed', succeededCount: ITEMS });
    expect(pagesOf(listItems, dataset.id)).toEqual([
      [0, EXPERIMENT_READ_PAGE_SIZE],
      [1, EXPERIMENT_READ_PAGE_SIZE],
      [2, EXPERIMENT_READ_PAGE_SIZE],
    ]);
    expect(direct.getItemsByVersion).toBe(0);
    expect(summary.results.map(result => result.itemId)).toEqual(expectedOrder);
  });

  it('the durable workflow reads the dataset version in pages and runs every item once', async () => {
    const { mastra, storage, dataset, experiments, expectedOrder, listItems, direct } = await setup();
    const { experimentId } = await dataset.createExperiment({
      targetType: 'workflow',
      targetId: 'echo-target',
      scorers: [],
    });

    await mastra.__ensureExperimentWorkflow();
    const run = await mastra.__getInternalWorkflow(EXPERIMENT_WORKFLOW_ID).createRun({ runId: experimentId });
    await run.startAsync({ inputData: { datasetId: dataset.id, experimentId, maxConcurrency: 20 } });

    await expect(waitForExperiment(storage, experimentId)).resolves.toMatchObject({
      status: 'completed',
      succeededCount: ITEMS,
    });
    expect(pagesOf(listItems, dataset.id)).toEqual([
      [0, EXPERIMENT_READ_PAGE_SIZE],
      [1, EXPERIMENT_READ_PAGE_SIZE],
      [2, EXPERIMENT_READ_PAGE_SIZE],
    ]);
    expect(direct.getItemsByVersion).toBe(0);
    const { results } = await experiments.listExperimentResults({
      experimentId,
      pagination: { page: 0, perPage: false },
    });
    expect(results.map(result => result.itemId).sort()).toEqual([...expectedOrder].sort());
  });

  it('comparing experiments sees every result once while a result is rewritten during the comparison', async () => {
    const { mastra, dataset, experiments, listResults } = await setup();
    const run = () =>
      dataset.startExperiment({ targetType: 'workflow', targetId: 'echo-target', scorers: [], maxConcurrency: 20 });
    const [a, b] = [await run(), await run()];

    // After each experiment's first results read, a retry rewrites one of the results it returned,
    // moving it to the end of the `startedAt` order. Offset pages read after that would skip one
    // result and return the moved one twice.
    const listResultsImpl = Object.getPrototypeOf(experiments).listExperimentResults;
    const rewritten = new Set<string>();
    listResults.mockImplementation(async args => {
      const page = await listResultsImpl.call(experiments, args);
      if (!rewritten.has(args.experimentId) && page.results.length > 0) {
        rewritten.add(args.experimentId);
        const moved = page.results[0]!;
        await experiments.upsertExperimentResult({ ...moved, startedAt: new Date(Date.now() + 60_000) });
      }
      return page;
    });

    const comparison = await mastra.datasets.compareExperiments({ experimentIds: [a.experimentId, b.experimentId] });

    expect(rewritten.size).toBe(2);
    expect(comparison.items).toHaveLength(ITEMS);
    for (const item of comparison.items) {
      expect(item.results[a.experimentId]).not.toBeNull();
      expect(item.results[b.experimentId]).not.toBeNull();
    }
  });
});
