import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { Dataset, DatasetsManager } from '@mastra/core/datasets';
import type { ExperimentEvent } from '@mastra/core/datasets';
import { MastraError } from '@mastra/core/error';
import { createScorer } from '@mastra/core/evals';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { MastraServer } from '@mastra/hono';
import { Memory } from '@mastra/memory';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { z } from 'zod';
import { MastraPlatformError, MastraProject, PlatformAgent, PlatformDataset, PlatformDatasets } from '../index';

const PROJECT_ID = 'proj_datasets';
const ACCESS_TOKEN = 'project-token';
const MAX_RESULT_SCORES = 50;

type SubmittedResult = { itemId: string; completedAt?: string; traceId?: string; scores?: Record<string, unknown>[] };

/** Text of the last user message in a model prompt. */
function lastUserText(prompt: { role: string; content: unknown }[]): string {
  const content = prompt.findLast(message => message.role === 'user')?.content;
  if (typeof content === 'string') return content;
  return (content as { type: string; text?: string }[]).map(part => part.text ?? '').join('');
}

/** A model that answers `answer: <question>`, and fails when asked to. */
function echoModel() {
  const usage = { inputTokens: 3, outputTokens: 3, totalTokens: 6 };
  return new MockLanguageModelV2({
    doGenerate: async ({ prompt }) => {
      const question = lastUserText(prompt);
      if (question.includes('Fail please')) throw new Error('The model is down');
      return {
        content: [{ type: 'text', text: `answer: ${question}` }],
        finishReason: 'stop',
        usage,
        warnings: [],
      };
    },
    doStream: async ({ prompt }) => {
      const question = lastUserText(prompt);
      if (question.includes('Fail please')) throw new Error('The model is down');
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 'text-1' },
          { type: 'text-delta', id: 'text-1', delta: `answer: ${question}` },
          { type: 'text-end', id: 'text-1' },
          { type: 'finish', finishReason: 'stop', usage },
        ] as never[]),
      };
    },
  });
}

type Fault = { method: string; path: RegExp; status: number; times: number };

/**
 * A stand-in for Mastra Platform's datasets API under `/v1/server/projects/:projectId`. The Platform
 * serves datasets with Mastra's own route handlers, so this mounts them on a real Mastra server.
 * Around them it reproduces the Platform's own rules: experiments created from code take no target,
 * a result's scores (sent to observability, recorded here) need `completedAt`, at most 50, and a
 * comparison only takes experiments of the dataset it's asked under.
 */
async function startPlatform() {
  const storage = new InMemoryStore();
  // The project's managed agent, served by Mastra's own agent routes as the Managed Agents runtime does.
  const support = new Agent({
    id: 'support',
    name: 'Support',
    instructions: 'Answer support questions.',
    model: echoModel(),
    memory: new Memory({ storage }),
  });
  const mastra = new Mastra({ logger: false, storage, agents: { support } });
  const prefix = `/v1/server/projects/${PROJECT_ID}`;
  const submitted: SubmittedResult[] = [];
  const agentRuns: Record<string, any>[] = [];
  // Every request this API answered, as `METHOD /path` under the project prefix.
  const requests: string[] = [];
  const faults: { transient: Fault[]; rejectUploadsAfter?: number } = { transient: [] };
  // Each result row as core's handler saved it, before any later write could change it.
  const savedRows: Record<string, unknown>[] = [];
  const scoreStore: { mode: 'stored' | 'unconfirmed' | 'unconfirmed-after-finalize' | 'gateway-down' } = {
    mode: 'stored',
  };
  const app = new Hono();

  app.use('/v1/server/projects/:projectId/*', async (c, next) => {
    if (c.req.header('authorization') !== `Bearer ${ACCESS_TOKEN}`) return c.json({ error: 'Unauthorized' }, 401);
    if (c.req.param('projectId') !== PROJECT_ID) return c.json({ error: 'Project not found' }, 404);
    const path = c.req.path.slice(prefix.length);
    requests.push(`${c.req.method} ${path}`);
    // A rate limit or an outage in front of the API, for the next `times` matching requests.
    const fault = faults.transient.find(f => f.times > 0 && f.method === c.req.method && f.path.test(path));
    if (fault) {
      fault.times--;
      return c.json({ error: 'unavailable' }, fault.status as 429 | 503);
    }
    return next();
  });
  // A project access token carries no user, so a run must name the end user it acts for.
  app.post(`${prefix}/agents/:agentId/stream`, async (c, next) => {
    const body = (await c.req.raw.clone().json()) as Record<string, unknown>;
    agentRuns.push(body);
    if (typeof body.resourceId !== 'string') return c.json({ error: 'resourceId is required' }, 400);
    return next();
  });
  app.post(`${prefix}/datasets/:datasetId/experiments`, async (c, next) => {
    const body = (await c.req.raw.clone().json()) as Record<string, unknown>;
    if ('targetType' in body || 'targetId' in body || 'scorers' in body || body.start !== false) {
      return c.json({ error: 'invalid_dataset_request' }, 400);
    }
    return next();
  });
  app.post(`${prefix}/datasets/:datasetId/experiments/:experimentId/results`, async (c, next) => {
    const body = (await c.req.raw.clone().json()) as SubmittedResult;
    if (body.scores && (body.scores.length > MAX_RESULT_SCORES || !body.completedAt)) {
      return c.json({ error: 'invalid_dataset_request' }, 400);
    }
    if (faults.rejectUploadsAfter !== undefined && submitted.length >= faults.rejectUploadsAfter) {
      return c.json({ error: 'invalid_dataset_request' }, 400);
    }
    submitted.push(body);
    if (scoreStore.mode === 'gateway-down') return c.html('<html>502 Bad Gateway</html>', 502);
    await next();
    if (c.res.status !== 200) return;
    savedRows.push((await c.res.clone().json()) as Record<string, unknown>);
    // The Platform saves the row with core's handler, then publishes the scores; when it can't
    // confirm they were stored it answers 502 with this detail, after the row is saved.
    if (scoreStore.mode !== 'stored' && body.scores?.length) {
      // Publishing the scores takes a while, so the row's timestamps are already in the past.
      await new Promise(resolve => setTimeout(resolve, 20));
      if (scoreStore.mode === 'unconfirmed-after-finalize') {
        // Another worker finalizes the experiment while this one is waiting on the scores.
        const dataset = await mastra.datasets.get({ id: c.req.param('datasetId') });
        await dataset.finalizeExperiment({ experimentId: c.req.param('experimentId') });
      }
      c.res = c.json({ detail: 'Scores could not be stored' }, 502);
      return;
    }
    // The Platform returns core's result row as is; it doesn't send `scoreFailures` today.
    const { scoreFailures: _scoreFailures, ...row } = (await c.res.json()) as Record<string, unknown>;
    c.res = c.json(row);
  });
  app.post(`${prefix}/datasets/:datasetId/compare`, async (c, next) => {
    const { experimentIds } = (await c.req.raw.clone().json()) as { experimentIds: string[] };
    const experiments = await Promise.all(
      experimentIds.map(experimentId => mastra.datasets.getExperiment({ experimentId })),
    );
    if (experiments.some(experiment => experiment?.datasetId !== c.req.param('datasetId'))) {
      return c.json({ error: 'Experiment not found' }, 404);
    }
    return next();
  });
  await new MastraServer({ app, mastra, prefix }).init();

  const server = await new Promise<ServerType>(resolve => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;
  return {
    apiUrl: `http://127.0.0.1:${port}`,
    mastra,
    submitted,
    savedRows,
    scoreStore,
    agentRuns,
    requests,
    faults,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

let platform: Awaited<ReturnType<typeof startPlatform>>;
let project: MastraProject;

beforeAll(async () => {
  platform = await startPlatform();
});

afterAll(async () => {
  await platform.close();
});

afterEach(() => {
  platform.submitted.length = 0;
  platform.savedRows.length = 0;
  platform.scoreStore.mode = 'stored';
  platform.agentRuns.length = 0;
  platform.requests.length = 0;
  platform.faults.transient = [];
  platform.faults.rejectUploadsAfter = undefined;
});

beforeAll(() => {
  project = new MastraProject({ accessToken: ACCESS_TOKEN, projectId: PROJECT_ID, apiUrl: platform.apiUrl });
});

async function expectMastraError(promise: Promise<unknown>, id: string) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(MastraError);
  expect((error as MastraError).id).toBe(id);
}

async function expectRefusal(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(MastraPlatformError);
  expect(error).toMatchObject({ status: 400, body: { code } });
}

function publicMethods(prototype: object): string[] {
  return Object.getOwnPropertyNames(prototype).filter(
    name => name !== 'constructor' && typeof Object.getOwnPropertyDescriptor(prototype, name)?.value === 'function',
  );
}

describe('PlatformDatasets', () => {
  it('overrides every public method of core Dataset and DatasetsManager', () => {
    // An inherited method would run core's storage code against an empty in-memory store.
    for (const [base, platformClass] of [
      [Dataset.prototype, PlatformDataset.prototype],
      [DatasetsManager.prototype, PlatformDatasets.prototype],
    ] as const) {
      const missing = publicMethods(base).filter(name => !Object.prototype.hasOwnProperty.call(platformClass, name));
      expect(missing).toEqual([]);
    }
  });

  it('is a drop-in for mastra.datasets and Dataset in user code', async () => {
    expectTypeOf(project.datasets).toMatchTypeOf<Pick<Mastra, 'datasets'>['datasets']>();
    const lab: Pick<Mastra, 'datasets'> = { datasets: project.datasets };
    const dataset: Dataset = await lab.datasets.create({ name: 'drop-in' });
    expect(dataset).toBeInstanceOf(PlatformDataset);
    expect(dataset).toBeInstanceOf(Dataset);
    await lab.datasets.delete({ id: dataset.id });
  });

  it('creates, reads, updates, lists and deletes datasets with core types', async () => {
    const dataset = await project.datasets.create({
      name: 'Billing questions',
      description: 'Support evals',
      metadata: { split: 'dev' },
      inputSchema: z.object({ question: z.string() }),
    });

    const details = await (await project.datasets.get({ id: dataset.id })).getDetails();
    expect(details).toMatchObject({ id: dataset.id, name: 'Billing questions', metadata: { split: 'dev' } });
    expect(details.createdAt).toBeInstanceOf(Date);
    expect(details.inputSchema).toMatchObject({ type: 'object', properties: { question: { type: 'string' } } });
    // The stored record is the one the Platform's handlers wrote.
    const stored = await (await platform.mastra.getStorage()!.getStore('datasets'))!.getDatasetById({ id: dataset.id });
    expect(stored?.name).toBe('Billing questions');

    const updated = await dataset.update({ description: 'Billing evals', metadata: { split: 'test' } });
    expect(updated).toMatchObject({ description: 'Billing evals', metadata: { split: 'test' } });
    expect(updated.updatedAt).toBeInstanceOf(Date);

    const listed = await project.datasets.list({ filters: { name: 'BILLING' } });
    expect(listed.datasets.map(d => d.id)).toEqual([dataset.id]);
    expect(listed.datasets[0]!.createdAt).toBeInstanceOf(Date);

    await project.datasets.delete({ id: dataset.id });
    await expectMastraError(project.datasets.get({ id: dataset.id }), 'DATASET_NOT_FOUND');
  });

  it('pages through every dataset for perPage: false and filters that match on this side', async () => {
    const created = await Promise.all(
      Array.from({ length: 105 }, (_, i) => project.datasets.create({ name: `paging-${String(i).padStart(3, '0')}` })),
    );
    try {
      const all = await project.datasets.list({ perPage: false, filters: { name: 'paging-' } });
      expect(all.datasets).toHaveLength(105);
      expect(all.pagination).toMatchObject({ total: 105, perPage: false, hasMore: false });

      // Like core, an empty targetIds filters nothing out.
      const noTargets = await project.datasets.list({ perPage: false, filters: { name: 'paging-', targetIds: [] } });
      expect(noTargets.datasets).toHaveLength(105);

      const someIds = [created[3]!.id, created[104]!.id];
      const byId = await project.datasets.list({ filters: { datasetIds: someIds } });
      expect(byId.datasets.map(d => d.id).sort()).toEqual([...someIds].sort());

      const secondPage = await project.datasets.list({ page: 1, perPage: 50, filters: { name: 'paging-' } });
      expect(secondPage.datasets).toHaveLength(50);
      expect(secondPage.pagination).toMatchObject({ total: 105, page: 1, perPage: 50, hasMore: true });
    } finally {
      await Promise.all(created.map(d => project.datasets.delete({ id: d.id })));
    }
  });

  it('manages items, versions and item history', async () => {
    const dataset = await project.datasets.create({ name: 'items' });
    const first = await dataset.addItem({ input: { question: 'Where is my invoice?' }, groundTruth: 'Billing' });
    expect(first.createdAt).toBeInstanceOf(Date);
    const batch = await dataset.addItems({
      items: Array.from({ length: 120 }, (_, i) => ({ input: { question: `q${i}` }, externalId: `ext-${i}` })),
    });
    expect(batch).toHaveLength(120);

    const { version } = await dataset.getDetails();
    // A version on its own returns every item at that version, past the first page.
    const all = await dataset.listItems({ version });
    expect(Array.isArray(all) && all.length).toBe(121);
    // The snapshot keeps the order asked for.
    const oldestFirst = await dataset.listItems({ version, orderBy: { field: 'createdAt', direction: 'ASC' } });
    const newestFirst = await dataset.listItems({ version, orderBy: { field: 'createdAt', direction: 'DESC' } });
    expect(Array.isArray(oldestFirst) && oldestFirst[0]!.id).toBe(first.id);
    expect(Array.isArray(newestFirst) && newestFirst.at(-1)!.id).toBe(first.id);

    const page = await dataset.listItems({ page: 0, perPage: 10 });
    expect(Array.isArray(page)).toBe(false);
    expect(!Array.isArray(page) && page.items).toHaveLength(10);
    expect(!Array.isArray(page) && page.pagination).toMatchObject({ total: 121, hasMore: true });

    const updatedItem = await dataset.updateItem({ itemId: first.id, groundTruth: 'Billing > Invoices' });
    expect(updatedItem.groundTruth).toBe('Billing > Invoices');
    expect((await dataset.getItem({ itemId: first.id }))?.groundTruth).toBe('Billing > Invoices');
    expect((await dataset.getItem({ itemId: first.id, version: first.datasetVersion }))?.groundTruth).toBe('Billing');
    expect(await dataset.getItem({ itemId: 'missing' })).toBeNull();

    const history = await dataset.getItemHistory({ itemId: first.id });
    expect(history.map(row => row.groundTruth)).toEqual(expect.arrayContaining(['Billing', 'Billing > Invoices']));
    expect(history[0]!.createdAt).toBeInstanceOf(Date);

    const versions = await dataset.listVersions();
    expect(versions.versions.length).toBeGreaterThanOrEqual(3);
    expect(versions.versions[0]!.createdAt).toBeInstanceOf(Date);

    await dataset.deleteItem({ itemId: batch[0]!.id });
    await dataset.deleteItems({ itemIds: [batch[1]!.id, batch[2]!.id] });
    const remaining = await dataset.listItems({ version: (await dataset.getDetails()).version });
    expect(Array.isArray(remaining) && remaining.length).toBe(118);
    // Purging keeps the item's identity and scrubs what the user stored in it.
    await dataset.purgeItem({ itemId: batch[3]!.id });
    expect((await dataset.getItem({ itemId: batch[3]!.id }))?.input).not.toEqual({ question: 'q3' });

    await project.datasets.delete({ id: dataset.id });
  });

  it('compares experiments of a dataset item by item, against the baseline', async () => {
    const dataset = await project.datasets.create({ name: 'passwords' });
    const [reset, refund] = await dataset.addItems({
      items: [
        { input: 'How do I reset my password?', groundTruth: 'Account > Password' },
        { input: 'Where is my refund?', groundTruth: 'Billing > Refunds' },
      ],
    });
    const run = async (name: string, answers: [string, string]) => {
      const { experimentId } = await dataset.createExperiment({ name });
      for (const [item, output] of [
        [reset!, answers[0]],
        [refund!, answers[1]],
      ] as const) {
        await dataset.submitExperimentResult({ experimentId, itemId: item.id, output });
      }
      await dataset.finalizeExperiment({ experimentId });
      return experimentId;
    };
    const terse = await run('terse', ['Account > Password', 'Billing']);
    const exact = await run('exact', ['Account > Password', 'Billing > Refunds']);

    const comparison = await project.datasets.compareExperiments({ experimentIds: [terse, exact] });

    expect(comparison.baselineId).toBe(terse);
    const refundRow = comparison.items.find(item => item.itemId === refund!.id);
    expect(refundRow).toMatchObject({
      input: 'Where is my refund?',
      groundTruth: 'Billing > Refunds',
      results: { [terse]: { output: 'Billing' }, [exact]: { output: 'Billing > Refunds' } },
    });

    const swapped = await project.datasets.compareExperiments({ experimentIds: [terse, exact], baselineId: exact });
    expect(swapped.baselineId).toBe(exact);

    await project.datasets.delete({ id: dataset.id });
  });

  it('refuses to compare fewer than two experiments, or experiments it cannot find', async () => {
    const dataset = await project.datasets.create({ name: 'compare errors' });
    const other = await project.datasets.create({ name: 'compare errors, other dataset' });
    await dataset.addItem({ input: 'a' });
    await other.addItem({ input: 'b' });
    const { experimentId } = await dataset.createExperiment({ name: 'one' });
    const { experimentId: elsewhere } = await other.createExperiment({ name: 'elsewhere' });

    await expectMastraError(
      project.datasets.compareExperiments({ experimentIds: [experimentId, experimentId] }),
      'COMPARE_INVALID_INPUT',
    );
    await expectMastraError(
      project.datasets.compareExperiments({ experimentIds: [experimentId, elsewhere], baselineId: 'missing' }),
      'COMPARE_INVALID_INPUT',
    );
    await expectMastraError(
      project.datasets.compareExperiments({ experimentIds: ['missing', experimentId] }),
      'EXPERIMENT_NOT_FOUND',
    );
    await expectMastraError(
      project.datasets.compareExperiments({ experimentIds: [experimentId, elsewhere] }),
      'EXPERIMENT_NOT_FOUND',
    );

    await project.datasets.delete({ id: dataset.id });
    await project.datasets.delete({ id: other.id });
  });

  it('refuses options and methods the Platform cannot honor instead of dropping them', async () => {
    await expectRefusal(
      project.datasets.create({ id: 'gold-dev', name: 'gold' }),
      'PLATFORM_DATASETS_UNSUPPORTED_OPTION',
    );
    await expectRefusal(
      project.datasets.list({ filters: { organizationId: 'org_1' } }),
      'PLATFORM_DATASETS_UNSUPPORTED_OPTION',
    );
    await expectRefusal(
      project.datasets.compareExperiments({ experimentIds: ['a', 'b'], projectId: 'proj_other' }),
      'PLATFORM_DATASETS_UNSUPPORTED_OPTION',
    );

    const dataset = await project.datasets.create({ name: 'refusals' });
    await expectRefusal(
      dataset.createExperiment({ targetType: 'agent', targetId: 'support' }),
      'PLATFORM_DATASETS_UNSUPPORTED_OPTION',
    );
    await expectRefusal(dataset.listExperiments({ status: 'completed' }), 'PLATFORM_DATASETS_UNSUPPORTED_OPTION');
    await expectRefusal(
      dataset.runExperimentItem({ experimentId: 'exp_1', itemId: 'item_1' }),
      'PLATFORM_DATASETS_UNSUPPORTED_METHOD',
    );
    await project.datasets.delete({ id: dataset.id });
  });
});

describe('experiments uploaded from code', () => {
  // The call sequence of intelligence-research's lab driver (lab/driver.ts), which runs items
  // itself and submits results with a score per taxonomy tag.
  it('runs the lab driver sequence: create, submit with scores and errors, finalize, label, list', async () => {
    const dataset = await project.datasets.create({ name: 'issues-gold-v2-dev' });
    await dataset.addItems({
      items: [
        { input: { traceId: 't1', project: 'shipyard' }, groundTruth: { tags: ['missing-tool'] } },
        { input: { traceId: 't2', project: 'vox' }, groundTruth: { tags: [] } },
      ],
    });

    const lab = { datasets: project.datasets } satisfies Pick<Mastra, 'datasets'>;
    const ds = await lab.datasets.get({ id: dataset.id });
    const details = await ds.getDetails();
    const items = await ds.listItems({ version: details.version });
    if (!Array.isArray(items)) throw new Error('expected the version snapshot');

    const { experimentId, datasetVersion } = await ds.createExperiment({
      name: 'missing-tool baseline',
      description: 'trial 0',
      metadata: { model: 'openai/gpt-5-mini' },
      provenance: { source: 'tracelab-lab', sourceId: 'mastra-ai/intelligence-research', sourceVersion: 'abc123' },
      grouping: { experimentSetId: 'set-1', comparisonId: 'cmp-1', variantId: 'baseline', trialIndex: 0 },
      version: details.version,
    });
    expect(datasetVersion).toBe(details.version);

    const scores = [
      { scorerId: 'root-match', score: 1 },
      { scorerId: 'fix-area-match', score: 0, reason: 'different area' },
      ...Array.from({ length: 20 }, (_, i) => ({ scorerId: `tag-acc:tag-${i}`, score: i % 2 })),
    ];
    const startedAt = new Date();
    const result = await ds.submitExperimentResult({
      experimentId,
      itemId: items[0]!.id,
      output: { tags: ['missing-tool'] },
      scores,
      startedAt,
      completedAt: new Date(),
    });
    expect(result.startedAt).toBeInstanceOf(Date);
    // Today's Platform sends no `scoreFailures`; a 200 means the scores were stored.
    expect(result.scoreFailures).toEqual([]);
    // The Platform's refusal reaches the caller with its status and body.
    const tooMany = await ds
      .submitExperimentResult({
        experimentId,
        itemId: items[1]!.id,
        scores: Array.from({ length: 51 }, (_, i) => ({ scorerId: `s-${i}`, score: 1 })),
        completedAt: new Date(),
      })
      .catch((e: unknown) => e);
    expect(tooMany).toBeInstanceOf(MastraPlatformError);
    expect(tooMany).toMatchObject({ status: 400, body: { error: 'invalid_dataset_request' } });
    await ds.submitExperimentResult({
      experimentId,
      itemId: items[1]!.id,
      error: { message: 'judge timed out' },
      startedAt,
      completedAt: new Date(),
    });
    expect(platform.submitted[0]!.scores).toHaveLength(22);

    const finalized = await ds.finalizeExperiment({ experimentId });
    expect(finalized).toMatchObject({ status: 'completed', succeededCount: 1, failedCount: 1, skippedCount: 0 });
    expect(finalized.completedAt).toBeInstanceOf(Date);

    const labelled = await ds.updateExperiment({ experimentId, metadata: { submitted: 2, usd: 0.12 } });
    expect(labelled.metadata).toEqual({ submitted: 2, usd: 0.12 });

    const sameComparison = await ds.listExperiments({ comparisonId: 'cmp-1' });
    expect(sameComparison.experiments.map(e => e.id)).toEqual([experimentId]);
    expect(sameComparison.experiments[0]).toMatchObject({ variantId: 'baseline', targetType: null });

    const results = await ds.listExperimentResults({ experimentId });
    expect(results.results).toHaveLength(2);
    expect(results.results.find(r => r.itemId === items[1]!.id)?.error).toEqual({ message: 'judge timed out' });

    const reviewed = await ds.updateExperimentResult({
      id: results.results[0]!.id,
      experimentId,
      status: 'reviewed',
      tags: ['checked'],
    });
    expect(reviewed).toMatchObject({ status: 'reviewed', tags: ['checked'] });

    expect((await project.datasets.getExperiment({ experimentId }))?.id).toBe(experimentId);
    expect(await ds.getExperiment({ experimentId: 'missing' })).toBeNull();
    await ds.deleteExperiment({ experimentId });
    expect(await project.datasets.getExperiment({ experimentId })).toBeNull();
    await project.datasets.delete({ id: dataset.id });
  });

  it("returns the saved result when the Platform can't confirm its scores were stored", async () => {
    // A custom runner uploads a result with scores; the Platform saves the row, then its score
    // collector fails (quota pause, timeout, or rejected scores) and it answers 502. The runner
    // must get the saved row and learn which scores to resubmit, not an exception.
    const dataset = await project.datasets.create({ name: 'unconfirmed scores' });
    const [item] = await dataset.addItems({ items: [{ input: 'q1', externalId: 'scenario-1' }] });
    const { experimentId } = await dataset.createExperiment({});
    platform.scoreStore.mode = 'unconfirmed';

    // No startedAt: the Platform stamps it when it saves the row.
    const result = await dataset.submitExperimentResult({
      experimentId,
      itemId: item!.id,
      output: 'answer',
      completedAt: new Date(),
      scores: [
        { scorerId: 'accuracy', score: 1 },
        { scorerId: 'tone', score: 0.5 },
      ],
    });

    expect(result.scoreFailures).toEqual([
      { scorerId: 'accuracy', error: "The Platform couldn't confirm this score was stored" },
      { scorerId: 'tone', error: "The Platform couldn't confirm this score was stored" },
    ]);
    // The row comes back exactly as first saved: read, not written a second time.
    const firstSaved = platform.savedRows[0]!;
    expect(result).toMatchObject({ id: firstSaved.id, itemId: item!.id, output: 'answer' });
    expect(result.startedAt.toISOString()).toBe(firstSaved.startedAt);
    expect(result.completedAt?.toISOString()).toBe(firstSaved.completedAt);
    const [stored] = (await dataset.listExperimentResults({ experimentId })).results;
    expect(stored!.startedAt.toISOString()).toBe(firstSaved.startedAt);
    expect(platform.submitted).toHaveLength(1);
    const finalized = await dataset.finalizeExperiment({ experimentId });
    expect(finalized).toMatchObject({ succeededCount: 1, failedCount: 0, skippedCount: 0 });
    await project.datasets.delete({ id: dataset.id });
  });

  it('returns the saved result when the experiment was finalized while the scores were published', async () => {
    // Another worker finalizes the experiment between the Platform saving this row and answering
    // 502. Finalized experiments refuse new submissions, but the runner must still get its row.
    const dataset = await project.datasets.create({ name: 'finalized during publish' });
    const item = await dataset.addItem({ input: 'q1' });
    const { experimentId } = await dataset.createExperiment({});
    platform.scoreStore.mode = 'unconfirmed-after-finalize';

    const result = await dataset.submitExperimentResult({
      experimentId,
      itemId: item.id,
      output: 'answer',
      completedAt: new Date(),
      scores: [{ scorerId: 'accuracy', score: 1 }],
    });

    expect(result).toMatchObject({ itemId: item.id, output: 'answer' });
    expect(result.scoreFailures).toEqual([
      { scorerId: 'accuracy', error: "The Platform couldn't confirm this score was stored" },
    ]);
    expect((await dataset.getExperiment({ experimentId }))?.status).toBe('completed');
    await project.datasets.delete({ id: dataset.id });
  });

  it('still throws a 502 that does not come from the Platform storing scores, after retrying it', async () => {
    // A gateway 502 gives no proof the row was saved, so the caller must see the failure. Resending
    // a result replaces it, so the client retries first.
    const dataset = await project.datasets.create({ name: 'gateway down' });
    const item = await dataset.addItem({ input: 'q1' });
    const { experimentId } = await dataset.createExperiment({});
    platform.scoreStore.mode = 'gateway-down';

    const error = await dataset
      .submitExperimentResult({
        experimentId,
        itemId: item.id,
        output: 'answer',
        completedAt: new Date(),
        scores: [{ scorerId: 'accuracy', score: 1 }],
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MastraPlatformError);
    expect(error).toMatchObject({ status: 502 });
    expect(platform.submitted).toHaveLength(4);
    await project.datasets.delete({ id: dataset.id });
  });
});

/** Text of stored messages, as an agent scorer receives them. */
function messagesText(messages: unknown): string {
  if (!Array.isArray(messages)) return '';
  return messages
    .flatMap(message => (message?.content?.parts ?? []) as { type: string; text?: string }[])
    .filter(part => part.type === 'text')
    .map(part => part.text)
    .join('');
}

/** Scores 1 when the agent answered `answer: <the question it was asked>`. */
const answersTheQuestion = createScorer({
  id: 'answers-question',
  description: 'The reply repeats the question',
  type: 'agent',
}).generateScore(({ run }) =>
  messagesText(run.output) === `answer: ${messagesText(run.input?.inputMessages)}` ? 1 : 0,
);

const matchesGroundTruth = createScorer({ id: 'matches', description: 'Output equals ground truth' }).generateScore(
  ({ run }) => (run.output === run.groundTruth ? 1 : 0),
);

async function datasetWith(name: string, inputs: string[]) {
  const dataset = await project.datasets.create({ name });
  const items = await dataset.addItems({ items: inputs.map(input => ({ input, groundTruth: input.toUpperCase() })) });
  return { dataset, items };
}

const byItem = <T extends { itemId: string }>(rows: T[], itemId: string) => rows.find(row => row.itemId === itemId)!;

describe('experiments run here and uploaded', () => {
  it('runs a registered agent over the items and uploads each result and score as it finishes', async () => {
    const { dataset, items } = await datasetWith('local agent', [
      'Where is my invoice?',
      'Cancel my plan',
      'Fail please',
    ]);
    const support = new Agent({ id: 'local-support', name: 'Support', instructions: 'Help.', model: echoModel() });
    const mastra = new Mastra({ logger: false, agents: { support } });
    const seen: { hook?: string; events: ExperimentEvent[] } = { events: [] };

    const summary = await dataset.startExperiment({
      target: mastra.getAgent('support'),
      scorers: [answersTheQuestion],
      name: 'baseline',
      metadata: { model: 'fixture' },
      maxConcurrency: 2,
      beforeAll: ({ experimentId }) => {
        seen.hook = experimentId;
      },
      onEvent: event => {
        seen.events.push(event);
      },
    });

    expect(summary).toMatchObject({ status: 'completed', succeededCount: 2, failedCount: 1, persistenceFailures: 0 });
    expect(summary.scoreFailures).toEqual([]);
    // Hooks, events and the Platform all see the same experiment.
    const stored = await dataset.getExperiment({ experimentId: summary.experimentId });
    expect(seen.hook).toBe(summary.experimentId);
    expect(seen.events.map(event => event.type)).toEqual([
      'experiment.run.started',
      'experiment.item.completed',
      'experiment.item.completed',
      'experiment.item.completed',
      'experiment.run.finished',
    ]);
    expect(stored).toMatchObject({
      name: 'baseline',
      status: 'completed',
      succeededCount: 2,
      failedCount: 1,
      skippedCount: 0,
      // The Platform holds no target for it: what ran is recorded in the metadata.
      targetType: null,
      metadata: { model: 'fixture', mastra: { runner: 'local', targetType: 'agent', targetId: 'local-support' } },
    });

    const { results } = await dataset.listExperimentResults({ experimentId: summary.experimentId });
    const [invoice, , failing] = items;
    expect(byItem(results, invoice!.id).output).toMatchObject({ text: 'answer: Where is my invoice?' });
    expect(byItem(results, failing!.id).error).toMatchObject({ message: expect.stringContaining('The model is down') });
    expect(byItem(platform.submitted, invoice!.id).scores).toEqual([
      { scorerId: 'answers-question', scorerName: 'answers-question', score: 1 },
    ]);
    await project.datasets.delete({ id: dataset.id });
  });

  it('runs a managed agent from project.getAgent as the target, each item in its own thread', async () => {
    const { dataset, items } = await datasetWith('managed agent', ['Where is my invoice?', 'Cancel my plan']);
    const support = await project.getAgent('support');
    expect(support).toBeInstanceOf(PlatformAgent);
    new Mastra({ logger: false, agents: { support } });

    const summary = await dataset.startExperiment({ target: support, scorers: [answersTheQuestion] });

    expect(summary).toMatchObject({ status: 'completed', succeededCount: 2, failedCount: 0 });
    // The scorer read the run's messages, as for a local agent.
    expect(summary.results.map(result => result.scores.map(score => score.score))).toEqual([[1], [1]]);
    expect(summary.results.map(result => result.output)).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: 'answer: Where is my invoice?' })]),
    );
    // The Platform ran the agent once per item, each in a thread of its own.
    expect(platform.agentRuns).toHaveLength(2);
    for (const run of platform.agentRuns) {
      expect(run.resourceId).toBe(`dataset-experiment:${summary.experimentId}:thread:${run.memory.thread.id}`);
      expect(items.map(item => item.id)).toContain(run.memory.thread.metadata.experimentItemId);
    }
    expect(new Set(platform.agentRuns.map(run => run.memory.thread.id)).size).toBe(2);
    expect(await dataset.getExperiment({ experimentId: summary.experimentId })).toMatchObject({
      status: 'completed',
      succeededCount: 2,
    });
    await project.datasets.delete({ id: dataset.id });
  });

  it("refuses what a managed agent can't honor, before running anything", async () => {
    const { dataset } = await datasetWith('managed refusals', ['Where is my invoice?']);
    const support = await project.getAgent('support');
    new Mastra({ logger: false, agents: { support } });

    await expectRefusal(
      dataset.startExperiment({ target: support, agentModel: 'openai/gpt-5-mini' }),
      'PLATFORM_DATASETS_UNSUPPORTED_OPTION',
    );
    await expectRefusal(
      dataset.startExperiment({ target: support, versions: { agents: { billing: { versionId: 'v1' } } } }),
      'PLATFORM_DATASETS_UNSUPPORTED_OPTION',
    );
    await expectRefusal(
      dataset.startExperiment({ target: support, unmockedToolPolicy: 'deny' }),
      'PLATFORM_DATASETS_UNSUPPORTED_OPTION',
    );
    // Tool mocks act on a local run; the Platform would run the real tools.
    await dataset.addItem({
      input: 'Refund order 7',
      toolMocks: [{ toolName: 'refund', args: { order: 7 }, output: { ok: true } }],
    });
    await expectRefusal(dataset.startExperiment({ target: support }), 'PLATFORM_DATASETS_UNSUPPORTED_OPTION');

    expect(platform.agentRuns).toHaveLength(0);
    expect((await dataset.listExperiments()).experiments).toHaveLength(0);
    await project.datasets.delete({ id: dataset.id });
  });

  it('refuses targets it cannot run and fails setup before creating the experiment', async () => {
    const { dataset } = await datasetWith('refused targets', ['q1']);

    const byId = await dataset.startExperiment({ targetType: 'agent', targetId: 'support' }).catch((e: unknown) => e);
    expect(byId).toMatchObject({ status: 400, body: { code: 'PLATFORM_DATASETS_UNSUPPORTED_OPTION' } });
    expect((byId as Error).message).toContain('project.getAgent');

    const unregistered = new Agent({ id: 'loose', name: 'Loose', instructions: 'Help.', model: echoModel() });
    const loose = await dataset.startExperiment({ target: unregistered }).catch((e: unknown) => e);
    expect(loose).toMatchObject({ status: 400, body: { code: 'PLATFORM_DATASETS_UNSUPPORTED_OPTION' } });
    expect((loose as Error).message).toContain('not registered');
    // A sub-agent shares its supervisor's Mastra but isn't registered in it by id.
    const helper = new Agent({ id: 'helper', name: 'Helper', instructions: 'Help.', model: echoModel() });
    const supervisor = new Agent({
      id: 'supervisor',
      name: 'Supervisor',
      instructions: 'Delegate.',
      model: echoModel(),
      agents: { helper },
    });
    new Mastra({ logger: false, agents: { supervisor } });
    await supervisor.listAgents();
    expect(helper.getMastraInstance()).toBeDefined();
    const subAgent = await dataset.startExperiment({ target: helper }).catch((e: unknown) => e);
    expect((subAgent as Error).message).toContain('not registered');

    await expectRefusal(dataset.startExperiment({}), 'PLATFORM_DATASETS_UNSUPPORTED_OPTION');
    await expectRefusal(
      dataset.startExperimentAsync({ task: ({ input }) => input, durable: true }),
      'PLATFORM_DATASETS_UNSUPPORTED_OPTION',
    );
    // A scorer id must name a scorer registered where the experiment runs.
    await expectMastraError(
      dataset.startExperiment({ task: ({ input }) => input, scorers: ['not-registered'] }),
      'EXPERIMENT_SCORER_NOT_FOUND',
    );

    expect((await dataset.listExperiments()).experiments).toHaveLength(0);
    await project.datasets.delete({ id: dataset.id });
  });

  it('runs an inline task and keeps a metadata.mastra key the caller set', async () => {
    const { dataset } = await datasetWith('inline task', ['q1', 'q2']);

    const summary = await dataset.startExperiment({
      task: ({ input }) => String(input).toUpperCase(),
      scorers: [matchesGroundTruth],
      metadata: { mastra: 'mine' },
    });

    expect(summary).toMatchObject({ status: 'completed', succeededCount: 2 });
    expect(platform.submitted.map(result => result.scores?.[0]?.score)).toEqual([1, 1]);
    const stored = await dataset.getExperiment({ experimentId: summary.experimentId });
    expect(stored).toMatchObject({ status: 'completed', succeededCount: 2, metadata: { mastra: 'mine' } });
    await project.datasets.delete({ id: dataset.id });
  });

  it("lists scores the Platform couldn't confirm, and scorers that failed here", async () => {
    const { dataset, items } = await datasetWith('score failures', ['q1']);
    const judge = createScorer({ id: 'judge', description: 'Always times out' }).generateScore(() => {
      throw new Error('judge timed out');
    });
    platform.scoreStore.mode = 'unconfirmed';

    const summary = await dataset.startExperiment({
      task: ({ input }) => String(input).toUpperCase(),
      scorers: [matchesGroundTruth, judge],
    });

    expect(summary.scoreFailures).toEqual([
      { itemId: items[0]!.id, scorerId: 'judge', error: expect.stringContaining('judge timed out') },
      { itemId: items[0]!.id, scorerId: 'matches', error: "The Platform couldn't confirm this score was stored" },
    ]);
    expect(summary.persistenceFailures).toBe(0);
    expect(await dataset.getExperiment({ experimentId: summary.experimentId })).toMatchObject({
      status: 'completed',
      succeededCount: 1,
    });
    await project.datasets.delete({ id: dataset.id });
  });

  it('keeps running when an upload fails, finalizes, and reports the items not uploaded', async () => {
    const { dataset } = await datasetWith('upload failure', ['q1', 'q2', 'q3']);
    // The Platform refuses every upload after the first, including the retry after the run.
    platform.faults.rejectUploadsAfter = 1;
    let tasks = 0;

    const summary = await dataset.startExperiment({
      task: ({ input }) => {
        tasks++;
        return String(input).toUpperCase();
      },
      maxConcurrency: 1,
    });

    // Two failures in a row stay under the limit of three, so every item ran.
    expect(tasks).toBe(3);
    expect(summary).toMatchObject({ status: 'completed', succeededCount: 3, persistenceFailures: 2 });
    // Items run in order: the first upload landed, the next two were refused.
    const [uploaded, ...rest] = summary.results;
    expect(uploaded!.persistenceError).toBeNull();
    const notUploaded = summary.results.filter(result => result.persistenceError);
    expect(notUploaded).toEqual(rest);
    // The message only, as core reports results its storage couldn't save; the output stays in the result.
    expect(notUploaded[0]).toMatchObject({
      output: String(notUploaded[0]!.input).toUpperCase(),
      persistenceError: { message: expect.stringContaining('invalid_dataset_request') },
    });
    expect(Object.keys(notUploaded[0]!.persistenceError!)).toEqual(['message']);
    // The experiment is closed anyway; the items that didn't land show as skipped.
    expect(await dataset.getExperiment({ experimentId: summary.experimentId })).toMatchObject({
      status: 'completed',
      succeededCount: 1,
      skippedCount: 2,
    });
    const { results } = await dataset.listExperimentResults({ experimentId: summary.experimentId });
    expect(results.map(result => result.itemId)).toEqual([uploaded!.itemId]);
    await project.datasets.delete({ id: dataset.id });
  });

  it('throws with the experiment ID when it cannot be finalized, so the caller can finalize it later', async () => {
    const { dataset } = await datasetWith('finalize down', ['q1', 'q2']);
    platform.faults.transient.push({ method: 'POST', path: /\/finalize$/, status: 503, times: 10 });

    const error = await dataset.startExperiment({ task: ({ input }) => input }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MastraError);
    expect(error).toMatchObject({ id: 'PLATFORM_EXPERIMENT_NOT_FINALIZED', cause: { status: 503 } });
    expect(platform.submitted).toHaveLength(2);
    const [experiment] = (await dataset.listExperiments()).experiments;
    expect(experiment?.status).toBe('running');
    const details = (error as MastraError).details as { experimentId: string; status: 'completed' | 'failed' };
    expect(details).toEqual({ experimentId: experiment!.id, status: 'completed' });

    // Once the Platform is reachable again, the error's details are enough to close the run.
    platform.faults.transient = [];
    expect(await dataset.finalizeExperiment(details)).toMatchObject({ status: 'completed', succeededCount: 2 });
    await project.datasets.delete({ id: dataset.id });
  });

  it('keeps a failed run failed when it is finalized later, from the error details', async () => {
    const { dataset } = await datasetWith('failed, finalize down', ['q1', 'q2']);
    platform.faults.transient.push({ method: 'POST', path: /\/finalize$/, status: 503, times: 10 });

    const error = await dataset
      .startExperiment({
        task: () => {
          throw new Error('The model is down');
        },
      })
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ id: 'PLATFORM_EXPERIMENT_NOT_FINALIZED', cause: { status: 503 } });
    const details = (error as MastraError).details as { experimentId: string; status: 'completed' | 'failed' };
    expect(details.status).toBe('failed');

    platform.faults.transient = [];
    expect(await dataset.finalizeExperiment(details)).toMatchObject({ status: 'failed', failedCount: 2 });
    await project.datasets.delete({ id: dataset.id });
  });

  it('reports the run error and the experiment to finalize when a stopped run cannot be finalized either', async () => {
    const { dataset } = await datasetWith('platform down, finalize down', ['q1', 'q2', 'q3', 'q4', 'q5']);
    platform.faults.rejectUploadsAfter = 1;
    platform.faults.transient.push({ method: 'POST', path: /\/finalize$/, status: 503, times: 10 });

    const error = await dataset
      .startExperiment({ task: ({ input }) => input, maxConcurrency: 1 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MastraError);
    expect(error).toMatchObject({
      id: 'PLATFORM_EXPERIMENT_NOT_FINALIZED',
      // What stopped the run stays the cause.
      cause: { id: 'EXPERIMENT_EVENT_OBSERVER_FAILED', cause: { status: 400 } },
    });
    const [experiment] = (await dataset.listExperiments()).experiments;
    expect(experiment?.status).toBe('running');
    const details = (error as MastraError).details as { experimentId: string; status: 'completed' | 'failed' };
    expect(details).toEqual({ experimentId: experiment!.id, status: 'failed' });

    platform.faults.transient = [];
    expect(await dataset.finalizeExperiment(details)).toMatchObject({
      status: 'failed',
      succeededCount: 1,
      skippedCount: 4,
    });
    await project.datasets.delete({ id: dataset.id });
  });

  it('retries a failed upload once after the run, and finalizes when it lands', async () => {
    const { dataset } = await datasetWith('upload recovered', ['q1', 'q2']);
    platform.faults.rejectUploadsAfter = 0;

    const summary = await dataset.startExperiment({
      task: ({ input }) => String(input).toUpperCase(),
      maxConcurrency: 1,
      onEvent: event => {
        // The Platform recovers after the first item's upload was refused.
        if (event.type === 'experiment.item.completed' && event.itemIndex === 0) {
          platform.faults.rejectUploadsAfter = undefined;
        }
      },
    });

    expect(summary.persistenceFailures).toBe(0);
    expect(summary.results.map(result => result.persistenceError)).toEqual([null, null]);
    expect(await dataset.getExperiment({ experimentId: summary.experimentId })).toMatchObject({
      status: 'completed',
      succeededCount: 2,
    });
    await project.datasets.delete({ id: dataset.id });
  });

  it('stops after three uploads in a row fail, finalizes what landed as failed, and rethrows', async () => {
    const { dataset } = await datasetWith('platform down', ['q1', 'q2', 'q3', 'q4', 'q5']);
    platform.faults.rejectUploadsAfter = 1;
    let tasks = 0;

    const error = await dataset
      .startExperiment({
        task: ({ input }) => {
          tasks++;
          return input;
        },
        maxConcurrency: 1,
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MastraError);
    expect(error).toMatchObject({ id: 'EXPERIMENT_EVENT_OBSERVER_FAILED', cause: { status: 400 } });
    // The fifth item never ran.
    expect(tasks).toBe(4);
    const [experiment] = (await dataset.listExperiments()).experiments;
    expect(experiment).toMatchObject({ status: 'failed', succeededCount: 1, skippedCount: 4 });
    await project.datasets.delete({ id: dataset.id });
  });

  it('returns a failed summary when beforeAll throws, and finalizes the experiment as failed with every item skipped', async () => {
    const { dataset } = await datasetWith('setup failure', ['q1', 'q2']);

    const summary = await dataset.startExperiment({
      task: ({ input }) => input,
      beforeAll: () => {
        throw new Error('fixtures missing');
      },
    });

    expect(summary).toMatchObject({ status: 'failed', succeededCount: 0, skippedCount: 2 });
    expect(await dataset.getExperiment({ experimentId: summary.experimentId })).toMatchObject({
      status: 'failed',
      skippedCount: 2,
    });
    await project.datasets.delete({ id: dataset.id });
  });

  it('finalizes a cancelled run as failed, with the items that never ran skipped', async () => {
    const { dataset } = await datasetWith('cancelled', ['q1', 'q2', 'q3']);
    const controller = new AbortController();

    const summary = await dataset.startExperiment({
      task: ({ input }) => {
        controller.abort();
        return input;
      },
      maxConcurrency: 1,
      signal: controller.signal,
    });

    expect(summary.status).toBe('failed');
    expect(await dataset.getExperiment({ experimentId: summary.experimentId })).toMatchObject({
      status: 'failed',
      succeededCount: 1,
      skippedCount: 2,
    });
    await project.datasets.delete({ id: dataset.id });
  });

  it('finalizes as failed when every item failed', async () => {
    const { dataset } = await datasetWith('all fail', ['q1', 'q2']);

    const summary = await dataset.startExperiment({
      task: () => {
        throw new Error('The model is down');
      },
    });

    expect(summary).toMatchObject({ status: 'failed', failedCount: 2, persistenceFailures: 0 });
    expect(await dataset.getExperiment({ experimentId: summary.experimentId })).toMatchObject({
      status: 'failed',
      failedCount: 2,
    });
    await project.datasets.delete({ id: dataset.id });
  });

  it('startExperimentAsync resolves once the experiment exists, then uploads in the background', async () => {
    const { dataset } = await datasetWith('async', ['q1', 'q2']);
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });

    const started = await dataset.startExperimentAsync({
      task: async ({ input }) => {
        await gate;
        return input;
      },
    });

    expect(started).toMatchObject({ status: 'pending', totalItems: 2 });
    expect(await dataset.getExperiment({ experimentId: started.experimentId })).not.toBeNull();
    expect(platform.submitted).toHaveLength(0);
    release();
    await vi.waitFor(
      async () =>
        expect(await dataset.getExperiment({ experimentId: started.experimentId })).toMatchObject({
          status: 'completed',
          succeededCount: 2,
        }),
      { timeout: 5000, interval: 20 },
    );
    await project.datasets.delete({ id: dataset.id });
  });
});

describe('retries', () => {
  it('retries rate limits and outages on calls that are safe to repeat', async () => {
    const dataset = await project.datasets.create({ name: 'retries' });
    const item = await dataset.addItem({ input: 'q1' });
    const { experimentId } = await dataset.createExperiment({});
    const count = (request: string) => platform.requests.filter(r => r === request).length;

    platform.faults.transient.push({ method: 'GET', path: /^\/datasets\/[^/]+$/, status: 503, times: 2 });
    platform.requests.length = 0;
    expect((await dataset.getDetails()).id).toBe(dataset.id);
    expect(count(`GET /datasets/${dataset.id}`)).toBe(3);

    platform.faults.transient.push({ method: 'POST', path: /\/results$/, status: 503, times: 1 });
    await dataset.submitExperimentResult({ experimentId, itemId: item.id, output: 'a', completedAt: new Date() });
    expect(platform.submitted).toHaveLength(1);
    await project.datasets.delete({ id: dataset.id });
  });

  it("doesn't repeat a create after an outage, since it may have been applied, but does after a rate limit", async () => {
    const dataset = await project.datasets.create({ name: 'no duplicate items' });
    const items = `POST /datasets/${dataset.id}/items`;

    platform.faults.transient.push({ method: 'POST', path: /\/items$/, status: 503, times: 1 });
    await expect(dataset.addItem({ input: 'q1' })).rejects.toMatchObject({ status: 503 });
    expect(platform.requests.filter(r => r === items)).toHaveLength(1);

    platform.faults.transient.push({ method: 'POST', path: /\/items$/, status: 429, times: 1 });
    await dataset.addItem({ input: 'q1' });
    expect(platform.requests.filter(r => r === items)).toHaveLength(3);
    expect(await dataset.listItems({ version: (await dataset.getDetails()).version })).toHaveLength(1);
    await project.datasets.delete({ id: dataset.id });
  });

  it('retries a dropped connection on a call that is safe to repeat', async () => {
    let dropped = 0;
    const flaky = new MastraProject({
      accessToken: ACCESS_TOKEN,
      projectId: PROJECT_ID,
      apiUrl: platform.apiUrl,
      fetch: async (input, init) => {
        if (dropped++ === 0) throw new TypeError('fetch failed');
        return fetch(input, init);
      },
    });

    const listed = await flaky.datasets.list();
    expect(listed.datasets).toBeDefined();
    expect(dropped).toBe(2);
  });
});
