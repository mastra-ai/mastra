// Error mapping and retries, through the stand-in with injected faults. Waits are recorded on a virtual
// clock (see `startBacked`), so no test sleeps for a retry.
import { MastraError } from '@mastra/core/error';
import type { DatasetsStorage, ExperimentsStorage } from '@mastra/core/storage';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BACKINGS, startBacked } from './__tests__/setup';
import type { Backed } from './__tests__/setup';
import type { Fault } from './__tests__/standin';
import { PlatformDatasetsStorageError } from '.';

const json = { 'content-type': 'application/json' };
const problemJson = { 'content-type': 'application/problem+json' };
const unavailable = (retrySafe: boolean) => ({
  status: 503,
  body: {
    name: 'MastraError',
    id: 'STORAGE_UNAVAILABLE',
    category: 'THIRD_PARTY',
    domain: 'STORAGE',
    retrySafe,
    detail: retrySafe
      ? 'The project database is unreachable. Retry shortly.'
      : 'The connection dropped while the write ran.',
  },
  headers: retrySafe ? { ...json, 'retry-after': '1' } : json,
});
const internal = {
  status: 500,
  body: { name: 'InternalError', id: 'DATASETS_STORAGE_INTERNAL', detail: 'Internal Server Error' },
};

let backed: Backed;
let datasets: DatasetsStorage;
let experiments: ExperimentsStorage;
const faultOnce = (op: string, fault: Fault) => {
  backed.standin.fault = (requested, attempt) => (requested === op && attempt === 1 ? fault : undefined);
};
const requestsFor = (op: string) => backed.standin.requests.filter(r => r.op === op);
const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (error: unknown) => error as PlatformDatasetsStorageError,
  );

beforeAll(async () => {
  backed = await startBacked('in-memory');
  ({ datasets, experiments } = backed.client({ retry: { attemptTimeoutMs: 300 } }));
});
afterAll(() => backed.close());
beforeEach(() => backed.clear());

describe('error mapping', () => {
  it('types a write before the project database exists, and reads an empty project', async () => {
    backed.standin.database = 'none';
    await expect(datasets.listDatasets({ pagination: { page: 0, perPage: 10 } })).resolves.toMatchObject({
      datasets: [],
    });
    const error = await failure(datasets.createDataset({ name: 'd' }));
    expect(error).toBeInstanceOf(PlatformDatasetsStorageError);
    expect(error).toBeInstanceOf(MastraError);
    expect(error).toMatchObject({
      id: 'PROJECT_DATABASE_NOT_SET_UP',
      category: 'USER',
      domain: 'STORAGE',
      operation: 'datasets.createDataset',
      status: 409,
      retrySafe: true,
      attempts: 1,
    });
    expect(error.message).toContain('project.setupAgents()');
  });

  it('types a failed project database', async () => {
    backed.standin.database = 'failed';
    const error = await failure(experiments.listExperiments({ pagination: { page: 0, perPage: 1 } }));
    expect(error).toMatchObject({ id: 'PROJECT_DATABASE_FAILED', category: 'USER', status: 409, retrySafe: true });
  });

  it('waits for a provisioning database until the budget runs out', async () => {
    backed.standin.database = 'provisioning';
    const error = await failure(datasets.createDataset({ name: 'd' }));
    expect(error).toMatchObject({
      id: 'PROJECT_DATABASE_PROVISIONING',
      category: 'SYSTEM',
      status: 503,
      retrySafe: true,
      retryAfterMs: 5000,
      attempts: 7,
    });
    expect(backed.sleeps).toEqual([5000, 5000, 5000, 5000, 5000, 5000]);
    expect(error.message).toContain('still being set up after 30 s');
    expect(backed.standin.runs.size).toBe(0);
  });

  it.each([
    [
      'a STORAGE_UNAVAILABLE that may have been applied',
      { runThen: unavailable(false) },
      'STORAGE_UNAVAILABLE',
      'THIRD_PARTY',
      503,
      false,
      1,
    ],
    ['a generic internal error', { runThen: internal }, 'DATASETS_STORAGE_INTERNAL', 'SYSTEM', 500, false, 1],
    [
      'a gateway page',
      { respond: { status: 502, text: '<html><body>Bad Gateway</body></html>' } },
      'DATASETS_STORAGE_HTTP_ERROR',
      'THIRD_PARTY',
      502,
      false,
      0,
    ],
    [
      'an API problem+json 500',
      { respond: { status: 500, body: { title: 'Internal Server Error', status: 500 }, headers: problemJson } },
      'DATASETS_STORAGE_HTTP_ERROR',
      'THIRD_PARTY',
      500,
      false,
      0,
    ],
    [
      'an unsupported operation',
      {
        respond: {
          status: 404,
          body: {
            name: 'UnknownOperation',
            id: 'DATASETS_STORAGE_OPERATION_UNSUPPORTED',
            detail: 'This Platform does not support the datasets storage operation "datasets.createDataset"',
          },
        },
      },
      'DATASETS_STORAGE_OPERATION_UNSUPPORTED',
      'SYSTEM',
      404,
      true,
      0,
    ],
    [
      'a rejected token',
      {
        respond: {
          status: 401,
          body: { title: 'Unauthorized', status: 401, detail: 'Invalid token' },
          headers: problemJson,
        },
      },
      'DATASETS_STORAGE_UNAUTHORIZED',
      'USER',
      401,
      true,
      0,
    ],
    [
      'a missing permission',
      {
        respond: {
          status: 403,
          body: { title: 'Forbidden', status: 403, detail: 'Missing datasets:write' },
          headers: problemJson,
        },
      },
      'DATASETS_STORAGE_FORBIDDEN',
      'USER',
      403,
      true,
      0,
    ],
  ] as const)('types %s on a write and sends it once', async (_label, fault, id, category, status, retrySafe, runs) => {
    faultOnce('datasets.createDataset', fault as Fault);
    const error = await failure(datasets.createDataset({ name: 'd' }));
    expect(error).toBeInstanceOf(PlatformDatasetsStorageError);
    expect(error).toMatchObject({ id, category, status, retrySafe, attempts: 1, operation: 'datasets.createDataset' });
    expect(requestsFor('datasets.createDataset')).toHaveLength(1);
    expect(backed.standin.runs.get('datasets.createDataset') ?? 0).toBe(runs);
  });

  it('types a route that is off for the org or the install', async () => {
    backed.standin.notAvailable = true;
    const error = await failure(datasets.getDatasetById({ id: 'x' }));
    expect(error).toMatchObject({
      id: 'DATASETS_STORAGE_NOT_AVAILABLE',
      category: 'USER',
      status: 404,
      retrySafe: true,
    });
    expect(error.message).toContain('Datasets must be enabled');
  });

  it('types a timeout on a write as possibly applied and sends it once', async () => {
    faultOnce('datasets.createDataset', { runThenHang: 1500 });
    const error = await failure(datasets.createDataset({ name: 'd' }));
    expect(error).toMatchObject({
      id: 'DATASETS_STORAGE_TIMEOUT',
      category: 'THIRD_PARTY',
      status: undefined,
      retrySafe: false,
      attempts: 1,
    });
    expect(error.message).toContain('a write may have been applied');
    expect(backed.standin.runs.get('datasets.createDataset')).toBe(1);
    expect((await backed.datasets.listDatasets({ pagination: { page: 0, perPage: 10 } })).datasets).toHaveLength(1);
  });

  it('types a dropped connection on a write as possibly applied', async () => {
    faultOnce('datasets.createDataset', { dropConnection: true });
    const error = await failure(datasets.createDataset({ name: 'd' }));
    expect(error).toMatchObject({ id: 'DATASETS_STORAGE_NETWORK', status: undefined, retrySafe: false, attempts: 1 });
    expect(requestsFor('datasets.createDataset')).toHaveLength(1);
  });

  it('retries a refused connection even for a write, then types it as never sent', async () => {
    const closed = await startBacked('in-memory');
    await closed.close();
    const error = await failure(closed.client().datasets.createDataset({ name: 'd' }));
    expect(error).toMatchObject({ id: 'DATASETS_STORAGE_NETWORK', retrySafe: true });
    expect(error.message).toContain('ECONNREFUSED');
    expect(error.attempts).toBeGreaterThan(1);
  });

  it('types a 200 without `result` instead of crashing', async () => {
    faultOnce('datasets.createDataset', { respond: { status: 200, body: { ok: true } } });
    const error = await failure(datasets.createDataset({ name: 'd' }));
    expect(error).toBeInstanceOf(PlatformDatasetsStorageError);
    expect(error).toMatchObject({
      id: 'DATASETS_STORAGE_HTTP_ERROR',
      operation: 'datasets.createDataset',
      status: 200,
      retrySafe: false,
      attempts: 1,
    });
    expect(error.message).toContain('without a readable result');
  });

  it('types a `result: null` from a write instead of returning it', async () => {
    faultOnce('datasets.createDataset', { runThen: { status: 200, body: { result: null } } });
    const error = await failure(datasets.createDataset({ name: 'd' }));
    expect(error).toMatchObject({ id: 'DATASETS_STORAGE_HTTP_ERROR', status: 200, retrySafe: false, attempts: 1 });
    expect(requestsFor('datasets.createDataset')).toHaveLength(1);
  });

  it('types a record where a list is due, and sends the write once', async () => {
    await backed.datasets.createDataset({ id: 'ds', name: 'ds' });
    faultOnce('datasets.batchInsertItems', { runThen: { status: 200, body: { result: { items: [] } } } });
    const error = await failure(datasets.batchInsertItems({ datasetId: 'ds', items: [{ input: 1 }] }));
    expect(error).toMatchObject({ id: 'DATASETS_STORAGE_HTTP_ERROR', status: 200, retrySafe: false, attempts: 1 });
    expect(backed.standin.runs.get('datasets.batchInsertItems')).toBe(1);
  });

  it('reads an explicit `result: null` as a lookup miss', async () => {
    faultOnce('datasets.getDatasetById', { respond: { status: 200, body: { result: null } } });
    await expect(datasets.getDatasetById({ id: 'missing' })).resolves.toBeNull();
    expect(requestsFor('datasets.getDatasetById')).toHaveLength(1);
  });

  it('passes store errors through as a local store throws them', async () => {
    const error = await failure(datasets.updateDataset({ id: 'missing', name: 'x' }));
    expect(error).not.toBeInstanceOf(PlatformDatasetsStorageError);
    expect(requestsFor('datasets.updateDataset')).toHaveLength(1);
  });
});

describe('retries', () => {
  const kinds = {
    read: { op: 'datasets.listDatasets', call: () => datasets.listDatasets({ pagination: { page: 0, perPage: 10 } }) },
    idempotent: { op: 'datasets.updateDataset', call: () => datasets.updateDataset({ id: 'ds', name: 'renamed' }) },
    write: { op: 'datasets.createDataset', call: () => datasets.createDataset({ name: 'new' }) },
  };
  beforeEach(async () => {
    await backed.datasets.createDataset({ id: 'ds', name: 'ds' });
  });

  // [failure, fault, retried for writes, recorded wait]
  const neverRan: Array<[string, Fault, number]> = [
    [
      'a provisioning database',
      {
        respond: {
          status: 503,
          body: {
            name: 'MastraError',
            id: 'PROJECT_DATABASE_PROVISIONING',
            category: 'SYSTEM',
            domain: 'STORAGE',
            detail: 'Being set up',
          },
          headers: { ...json, 'retry-after': '5' },
        },
      },
      5000,
    ],
    ['a retry-safe STORAGE_UNAVAILABLE', { respond: unavailable(true) }, 1000],
    [
      'a 429',
      { respond: { status: 429, body: { title: 'Too Many Requests', status: 429 }, headers: problemJson } },
      250,
    ],
  ];
  const mayHaveRun: Array<[string, Fault]> = [
    ['a STORAGE_UNAVAILABLE that may have been applied', { runThen: unavailable(false) }],
    ['a timeout', { runThenHang: 1500 }],
    ['a reset connection', { dropConnection: true }],
    ['a 502 page', { respond: { status: 502, text: 'Bad Gateway' } }],
    ['a 504', { respond: { status: 504, text: 'Gateway Timeout' } }],
    [
      'an API problem+json 500',
      { respond: { status: 500, body: { title: 'Internal Server Error', status: 500 }, headers: problemJson } },
    ],
    // A 2xx that can't be read doesn't say whether the call ran.
    ["a 200 that isn't JSON", { runThen: { status: 200, text: '<html>ok</html>' } }],
    ['a 200 without `result`', { runThen: { status: 200, body: {} } }],
  ];

  for (const [kind, { op, call }] of Object.entries(kinds)) {
    it.each(neverRan)(`retries a ${kind} after %s, waiting as told`, async (_label, fault, wait) => {
      faultOnce(op, fault);
      await expect(call()).resolves.toBeDefined();
      expect(requestsFor(op)).toHaveLength(2);
      expect(backed.standin.runs.get(op)).toBe(1);
      expect(backed.sleeps).toEqual([wait]);
    });

    it.each(mayHaveRun)(
      kind === 'write' ? `sends a write once after %s` : `retries a ${kind} after %s`,
      async (_label, fault) => {
        faultOnce(op, fault);
        if (kind === 'write') {
          await expect(call()).rejects.toMatchObject({ retrySafe: false, attempts: 1 });
          expect(requestsFor(op)).toHaveLength(1);
          expect(backed.standin.runs.get(op) ?? 0).toBeLessThanOrEqual(1);
        } else {
          await expect(call()).resolves.toBeDefined();
          expect(requestsFor(op)).toHaveLength(2);
        }
      },
    );

    it(`never retries a ${kind} after a generic internal error`, async () => {
      faultOnce(op, { respond: internal });
      await expect(call()).rejects.toMatchObject({ id: 'DATASETS_STORAGE_INTERNAL' });
      expect(requestsFor(op)).toHaveLength(1);
    });
  }

  it('backs off with full jitter up to 4 s and stops at the 30 s budget', async () => {
    backed.standin.fault = () => ({
      respond: { status: 429, body: { title: 'Too Many Requests', status: 429 }, headers: problemJson },
    });
    const error = await failure(kinds.read.call());
    expect(backed.sleeps).toEqual([250, 500, 1000, 2000, 4000, 4000, 4000, 4000, 4000, 4000]);
    expect(error).toMatchObject({ id: 'DATASETS_STORAGE_HTTP_ERROR', status: 429, retrySafe: true, attempts: 11 });
  });

  it('keeps an addExperimentResult to one send after an unknown outcome', async () => {
    const exp = await backed.experiments.createExperiment({
      datasetId: 'ds',
      datasetVersion: 0,
      targetType: 'agent',
      targetId: 'a',
      totalItems: 1,
    });
    faultOnce('experiments.addExperimentResult', { runThenHang: 1500 });
    const at = new Date();
    await expect(
      experiments.addExperimentResult({
        experimentId: exp.id,
        itemId: 'i',
        itemDatasetVersion: 0,
        input: 1,
        output: 2,
        groundTruth: null,
        error: null,
        startedAt: at,
        completedAt: at,
        retryCount: 0,
      }),
    ).rejects.toMatchObject({ id: 'DATASETS_STORAGE_TIMEOUT' });
    expect(backed.standin.runs.get('experiments.addExperimentResult')).toBe(1);
  });

  it('retries a batch whose items all have an externalId to the same items, without a new version', async () => {
    faultOnce('datasets.batchInsertItems', { runThenHang: 1500 });
    const items = await datasets.batchInsertItems({
      datasetId: 'ds',
      items: [
        { externalId: 'a', input: 1 },
        { externalId: 'b', input: 2 },
      ],
    });
    expect(backed.standin.runs.get('datasets.batchInsertItems')).toBe(2);
    const stored = await backed.datasets.listItems({ datasetId: 'ds', pagination: { page: 0, perPage: false } });
    expect(stored.items.map(item => item.id).sort()).toEqual(items.map(item => item.id).sort());
    expect((await backed.datasets.getDatasetById({ id: 'ds' }))!.version).toBe(1);
  });

  it('keeps retrySafe false when a retry after an unknown outcome then fails definitely', async () => {
    backed.standin.fault = (op, attempt) =>
      op !== 'datasets.batchInsertItems'
        ? undefined
        : attempt === 1
          ? { runThenHang: 1500 }
          : { respond: { status: 429, body: { detail: 'slow down' }, headers: { 'retry-after': '60' } } };
    const error = await failure(
      datasets.batchInsertItems({
        datasetId: 'ds',
        items: [
          { externalId: 'a', input: 1 },
          { externalId: 'b', input: 2 },
        ],
      }),
    );
    // A 429 alone is retry-safe; after a send that may have committed, it can't say the batch wasn't saved.
    expect(error).toMatchObject({ id: 'DATASETS_STORAGE_HTTP_ERROR', status: 429, retrySafe: false, attempts: 2 });
    expect(backed.standin.runs.get('datasets.batchInsertItems')).toBe(1);
  });

  // The externalId below is a getter, so JSON never sends it: the Platform inserts the item without one.
  it('classifies a batch by the ids actually sent, not getters JSON drops', async () => {
    class Item {
      input = 1;
      get externalId() {
        return 'a';
      }
    }
    faultOnce('datasets.batchInsertItems', { runThenHang: 1500 });
    const error = await failure(datasets.batchInsertItems({ datasetId: 'ds', items: [new Item()] }));
    expect(error).toMatchObject({ id: 'DATASETS_STORAGE_TIMEOUT', retrySafe: false, attempts: 1 });
    expect(backed.standin.runs.get('datasets.batchInsertItems')).toBe(1);
    const sent = JSON.parse(requestsFor('datasets.batchInsertItems')[0]!.body) as { args: [{ items: object[] }] };
    expect(sent.args[0].items[0]).not.toHaveProperty('externalId');
  });

  it('sends a batch without externalIds once after an unknown outcome', async () => {
    faultOnce('datasets.batchInsertItems', { runThenHang: 1500 });
    await expect(
      datasets.batchInsertItems({ datasetId: 'ds', items: [{ externalId: 'a', input: 1 }, { input: 2 }] }),
    ).rejects.toMatchObject({ id: 'DATASETS_STORAGE_TIMEOUT' });
    expect(backed.standin.runs.get('datasets.batchInsertItems')).toBe(1);
  });
});

// Every operation classified idempotent, sent twice: the second call succeeds and leaves the same state.
describe.each(BACKINGS)('idempotent operations repeat safely (%s)', name => {
  let twice: Backed;
  let client: ReturnType<Backed['client']>;
  let purgeId: string;
  beforeAll(async () => {
    twice = await startBacked(name);
    client = twice.client();
  });
  afterAll(() => twice.close());
  beforeEach(async () => {
    await twice.clear();
    await twice.datasets.createDataset({ id: 'ds', name: 'ds' });
    const [, purged] = await twice.datasets.batchInsertItems({
      datasetId: 'ds',
      items: [{ externalId: 'kept', input: 0 }, { input: 'purge me' }],
    });
    purgeId = purged!.id;
    const exp = await twice.experiments.createExperiment({
      id: 'exp',
      datasetId: 'ds',
      datasetVersion: 1,
      targetType: 'agent',
      targetId: 'a',
      totalItems: 1,
    });
    await twice.experiments.addExperimentResult({ ...result(), id: 'res', experimentId: exp.id });
  });

  const result = () => ({
    experimentId: 'exp',
    itemId: 'item',
    itemDatasetVersion: 1,
    input: 1,
    output: 2,
    groundTruth: null,
    error: null,
    startedAt: new Date('2025-01-01T00:00:00Z'),
    completedAt: new Date('2025-01-01T00:00:01Z'),
    retryCount: 0,
  });

  const operations: Array<[string, () => Promise<unknown>]> = [
    ['createDataset with an id', () => client.datasets.createDataset({ id: 'fixed', name: 'fixed' })],
    ['updateDataset', () => client.datasets.updateDataset({ id: 'ds', name: 'renamed', description: 'd' })],
    ['deleteDataset', () => client.datasets.deleteDataset({ id: 'ds' })],
    ['purgeItem', () => client.datasets.purgeItem({ id: purgeId, datasetId: 'ds' })],
    ['addItem with an externalId', () => client.datasets.addItem({ datasetId: 'ds', externalId: 'new', input: 1 })],
    [
      'addItem resending an accepted externalId',
      () => client.datasets.addItem({ datasetId: 'ds', externalId: 'kept', input: 0 }),
    ],
    [
      'batchInsertItems with externalIds',
      () =>
        client.datasets.batchInsertItems({
          datasetId: 'ds',
          items: [
            { externalId: 'kept', input: 0 },
            { externalId: 'x', input: 1 },
          ],
        }),
    ],
    [
      'updateExperiment',
      () => client.experiments.updateExperiment({ id: 'exp', status: 'running', succeededCount: 1 }),
    ],
    ['deleteExperiment', () => client.experiments.deleteExperiment({ id: 'exp' })],
    [
      'upsertExperimentResult',
      () => client.experiments.upsertExperimentResult({ ...result(), itemId: 'other', output: 3 }),
    ],
    [
      'updateExperimentResult',
      () => client.experiments.updateExperimentResult({ id: 'res', status: 'reviewed', tags: ['a'] }),
    ],
    ['deleteExperimentResults', () => client.experiments.deleteExperimentResults({ experimentId: 'exp' })],
  ];

  const snapshot = async () => {
    const page = { page: 0, perPage: false } as const;
    // Timestamps of the repeated write (`updatedAt`, a purge's `purgedAt`) may move; the state may not.
    const strip = <T extends object>(rows: T[]) =>
      rows
        .map(({ updatedAt: _u, ...row }: T & { updatedAt?: unknown }) => {
          const metadata = (row as { metadata?: Record<string, unknown> | null }).metadata;
          if (!metadata?.__purged) return row;
          const { purgedAt: _p, ...rest } = metadata;
          return { ...row, metadata: rest };
        })
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const all = (await twice.datasets.listDatasets({ pagination: page })).datasets;
    const items = await Promise.all(all.map(ds => twice.datasets.listItems({ datasetId: ds.id, pagination: page })));
    const versions = await Promise.all(
      all.map(ds => twice.datasets.listDatasetVersions({ datasetId: ds.id, pagination: page })),
    );
    const exps = (await twice.experiments.listExperiments({ pagination: page })).experiments;
    const results = await Promise.all(
      exps.map(exp => twice.experiments.listExperimentResults({ experimentId: exp.id, pagination: page })),
    );
    return {
      datasets: strip(all),
      items: strip(items.flatMap(page => page.items)),
      versions: strip(versions.flatMap(page => page.versions)),
      experiments: strip(exps),
      results: strip(results.flatMap(page => page.results)),
    };
  };

  it.each(operations)('%s', async (_label, run) => {
    const first = await run();
    const once = await snapshot();
    const second = await run();
    expect(await snapshot()).toEqual(once);
    // The second call answers with the same records.
    const ids = (value: unknown) =>
      (Array.isArray(value) ? value : [value]).map(row => (row as { id?: unknown } | undefined)?.id);
    expect(ids(second)).toEqual(ids(first));
  });
});
