// `project.getDatasetsStorage()` and `project.getExperimentsStorage()` back a local Mastra's datasets and
// experiments with a Platform project, through the stand-in for the Platform's datasets-storage route.
import { createRequire } from 'node:module';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { createScorer } from '@mastra/core/evals';
import { Mastra } from '@mastra/core/mastra';
import { DatasetsStorage, ExperimentsStorage, InMemoryStore, MastraCompositeStore } from '@mastra/core/storage';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { MastraProject } from '../mastra-platform';
import { startStandin } from './storage/__tests__/standin';

const CORE_VERSION = (createRequire(import.meta.url)('@mastra/core/package.json') as { version: string }).version;
const PROJECT_ID = 'proj_storage';
const ORG_ID = 'org_storage';

function supportModel() {
  const reply = (prompt: unknown) =>
    JSON.stringify(prompt).includes('refund') ? 'Refunds take 5 days.' : 'Please contact support.';
  return new MockLanguageModelV2({
    doGenerate: async ({ prompt }) => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      finishReason: 'stop' as const,
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      content: [{ type: 'text' as const, text: reply(prompt) }],
      warnings: [],
    }),
    doStream: async ({ prompt }) => ({
      rawCall: { rawPrompt: null, rawSettings: {} },
      stream: convertArrayToReadableStream([
        { type: 'text-start' as const, id: 't1' },
        { type: 'text-delta' as const, id: 't1', delta: reply(prompt) },
        { type: 'text-end' as const, id: 't1' },
        {
          type: 'finish' as const,
          finishReason: 'stop' as const,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        },
      ]),
      warnings: [],
    }),
  });
}

const exactMatch = createScorer({ id: 'exact-match', description: 'Output contains groundTruth' }).generateScore(
  ({ run }) => {
    const output = run.output as { text?: string } | string | undefined;
    const text = typeof output === 'string' ? output : JSON.stringify(output ?? '');
    return text.includes(String(run.groundTruth ?? '')) ? 1 : 0;
  },
);

const backing = new InMemoryStore();
await backing.init();
const standin = await startStandin({ storage: backing });
afterAll(() => standin.close());

function recordingFetch(requests: { url: string; headers: Headers }[]): typeof fetch {
  return (input, init) => {
    requests.push({ url: String(input), headers: new Headers(init?.headers) });
    return fetch(input, init);
  };
}

/** An unsigned JWT: the client reads the `projectId` claim without verifying it. */
function projectToken(projectId: string) {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ projectId })}.`;
}

describe('project.getDatasetsStorage() and project.getExperimentsStorage()', () => {
  const requests: { url: string; headers: Headers }[] = [];
  const project = new MastraProject({
    apiUrl: standin.url,
    projectId: PROJECT_ID,
    organizationId: ORG_ID,
    accessToken: 'project-token',
    fetch: recordingFetch(requests),
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    requests.length = 0;
    standin.maxRows = undefined;
  });

  const localMastra = () =>
    new Mastra({
      logger: false,
      agents: {
        support: new Agent({ id: 'support', name: 'support', instructions: 'Answer.', model: supportModel() }),
      },
      scorers: { 'exact-match': exactMatch },
      storage: new MastraCompositeStore({
        id: 'local-with-platform-datasets',
        default: new InMemoryStore(),
        domains: { datasets: project.getDatasetsStorage(), experiments: project.getExperimentsStorage() },
      }),
    });

  it('returns core storage domains', () => {
    expect(project.getDatasetsStorage()).toBeInstanceOf(DatasetsStorage);
    expect(project.getExperimentsStorage()).toBeInstanceOf(ExperimentsStorage);
  });

  it("runs a local Mastra's experiment with the rows stored in the project", async () => {
    const mastra = localMastra();

    const dataset = await mastra.datasets.create({ name: 'storage-accessor' });
    await dataset.addItems({
      items: [
        { input: 'How long do refunds take?', groundTruth: 'Refunds take 5 days.' },
        { input: 'My package is late', groundTruth: 'Refunds take 5 days.' },
      ],
    });
    const run = await dataset.startExperiment({ targetType: 'agent', targetId: 'support', scorers: ['exact-match'] });
    expect(run).toMatchObject({ status: 'completed', succeededCount: 2, failedCount: 0 });

    // The rows are in the stand-in's store, not the local default store.
    const platformDatasets = (await backing.getStore('datasets'))!;
    const platformExperiments = (await backing.getStore('experiments'))!;
    expect(await platformDatasets.getDatasetById({ id: dataset.id })).toMatchObject({ name: 'storage-accessor' });
    const { items } = await platformDatasets.listItems({ datasetId: dataset.id, pagination: { page: 0, perPage: 10 } });
    expect(items).toHaveLength(2);
    expect(await platformExperiments.getExperimentById({ id: run.experimentId })).toMatchObject({
      status: 'completed',
      succeededCount: 2,
    });
    const { results } = await platformExperiments.listExperimentResults({
      experimentId: run.experimentId,
      pagination: { page: 0, perPage: 10 },
    });
    expect(results.map(r => r.output)).toHaveLength(2);
    const local = (await mastra.getStorage()!.getStore('scores'))!;
    const { scores } = await local.listScoresByRunId({ runId: run.experimentId, pagination: { page: 0, perPage: 10 } });
    expect(scores.map(s => s.score).sort()).toEqual([0, 1]);

    // Every call went to this project's route with the project's credentials.
    expect(requests.length).toBeGreaterThan(0);
    for (const { url, headers } of requests) {
      expect(url).toMatch(
        new RegExp(
          `^${standin.url}/v1/server/projects/${PROJECT_ID}/datasets-storage/operations/(datasets|experiments)\\.`,
        ),
      );
      expect(headers.get('authorization')).toBe('Bearer project-token');
      expect(headers.get('x-organization-id')).toBe(ORG_ID);
      expect(headers.get('x-mastra-core-version')).toBe(CORE_VERSION);
    }
  });

  it('runs, compares and summarizes experiments with more rows than the Platform answers in one read', async () => {
    standin.maxRows = 3;
    const mastra = localMastra();
    const dataset = await mastra.datasets.create({ name: 'over-the-cap' });
    await dataset.addItems({
      items: Array.from({ length: 5 }, (_, i) => ({ input: `refund ${i}?`, groundTruth: 'Refunds take 5 days.' })),
    });
    const start = () => dataset.startExperiment({ targetType: 'agent', targetId: 'support', scorers: ['exact-match'] });
    const first = await start();
    const second = await start();
    expect(first).toMatchObject({ status: 'completed', succeededCount: 5, failedCount: 0 });
    expect(second).toMatchObject({ status: 'completed', succeededCount: 5, failedCount: 0 });

    const { items } = await mastra.datasets.compareExperiments({
      experimentIds: [first.experimentId, second.experimentId],
    });
    expect(items).toHaveLength(5);
    for (const item of items) {
      expect(item.results[first.experimentId]?.scores).toEqual({ 'exact-match': 1 });
      expect(item.results[second.experimentId]?.scores).toEqual({ 'exact-match': 1 });
    }

    const summary = await (await mastra.getStorage()!.getStore('experiments'))!.getReviewSummary();
    expect(summary).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ experimentId: first.experimentId, total: 5 }),
        expect.objectContaining({ experimentId: second.experimentId, total: 5 }),
      ]),
    );
    const unbounded = standin.requests.filter(
      r => r.op === 'datasets.getItemsByVersion' || r.body.includes('"perPage":false'),
    );
    expect(unbounded).toEqual([]);
  });

  it("uses a project configured from the environment, including the token's project", async () => {
    vi.stubEnv('MASTRA_PLATFORM_ACCESS_TOKEN', projectToken('proj_from_token'));
    vi.stubEnv('MASTRA_PROJECT_ID', '');
    vi.stubEnv('MASTRA_PLATFORM_API_URL', standin.url);
    vi.stubEnv('MASTRA_ORG_ID', 'org_from_env');
    const fromEnv = new MastraProject({ fetch: recordingFetch(requests) });

    await fromEnv.getDatasetsStorage().getDatasetById({ id: 'missing' });
    await fromEnv.getExperimentsStorage().getExperimentById({ id: 'missing' });
    expect(requests.map(r => r.url)).toEqual([
      `${standin.url}/v1/server/projects/proj_from_token/datasets-storage/operations/datasets.getDatasetById`,
      `${standin.url}/v1/server/projects/proj_from_token/datasets-storage/operations/experiments.getExperimentById`,
    ]);
    for (const { headers } of requests) expect(headers.get('x-organization-id')).toBe('org_from_env');
  });
});
