import { describe, expect, it, vi } from 'vitest';
import { InMemoryDB } from '../storage/domains/inmemory-db';
import { WorkflowsInMemory } from '../storage/domains/workflows/inmemory';
import { createRunStorage } from './run-storage';
import type { WorkflowRunState } from './types';

const ok = (output: unknown) => ({ status: 'success', output, payload: {}, startedAt: 1, endedAt: 2 }) as any;
const set = (key: string, value: unknown) => ({ op: 'set' as const, path: [key], value });

function snapshot(overrides: Record<string, any> = {}): WorkflowRunState {
  return {
    runId: 'r',
    status: 'running',
    value: {},
    context: { input: {} },
    activePaths: [],
    activeStepsPath: {},
    suspendedPaths: {},
    resumeLabels: {},
    serializedStepGraph: [],
    waitingPaths: {},
    timestamp: 1,
    ...overrides,
  } as WorkflowRunState;
}

function storageFor(storageVersion: 1 | 2) {
  const store = new WorkflowsInMemory({ db: new InMemoryDB() });
  const runStorage = createRunStorage({ storageVersion, workflowName: 'wf', runId: 'r', getStore: async () => store });
  return { store, runStorage };
}

const requestContext = {};

describe('RunStorage on storage v2', () => {
  it('loads the resource id from the header', async () => {
    const { runStorage } = storageFor(2);
    await runStorage.writeSnapshot(snapshot(), 'res');
    expect(await runStorage.loadResourceId()).toBe('res');
  });

  it('loads the header with only the asked step', async () => {
    const { runStorage } = storageFor(2);
    await runStorage.writeSnapshot(snapshot({ status: 'suspended', context: { input: {}, a: ok(1), b: ok(2) } }));

    const loaded = await runStorage.loadStep('a');
    expect(loaded?.status).toBe('suspended');
    expect(loaded?.context).toEqual({ a: ok(1) });
    expect(await createRunStorage({ ...args(), runId: 'missing' }).loadStep('a')).toBeNull();
  });

  it('loads steps as of the write that returned `upToSeq`, leaving out steps written again since', async () => {
    const { runStorage } = storageFor(2);
    await runStorage.writeSnapshot(snapshot());
    const first = await runStorage.writeStepResult({ stepId: 'a', result: ok(1), requestContext });
    const second = await runStorage.writeStepResult({ stepId: 'b', result: ok(2), requestContext });

    expect(await runStorage.loadSteps(['a', 'b'], { upToSeq: first!.seq })).toEqual({ a: ok(1) });
    expect(await runStorage.loadSteps(['a', 'b'], { upToSeq: second!.seq })).toEqual({ a: ok(1), b: ok(2) });

    await runStorage.writeStepResult({ stepId: 'a', result: ok(10), requestContext });
    expect(await runStorage.loadSteps(['a', 'b'], { upToSeq: second!.seq })).toEqual({ b: ok(2) });
    expect(await runStorage.loadSteps(['a', 'b'])).toEqual({ a: ok(10), b: ok(2) });
  });

  it('writes a step result with a state patch, keeping keys concurrent writers set', async () => {
    const { runStorage } = storageFor(2);
    await runStorage.writeSnapshot(snapshot({ value: { kept: true } }));

    const [a, b] = await Promise.all([
      runStorage.writeStepResult({ stepId: 'a', result: ok(1), requestContext, statePatch: [set('a', 1)] }),
      runStorage.writeStepResult({ stepId: 'b', result: ok(2), requestContext, statePatch: [set('b', 2)] }),
    ]);

    expect(a).toEqual({ results: { a: ok(1) }, seq: expect.any(Number) });
    expect(b).toEqual({ results: { b: ok(2) }, seq: expect.any(Number) });
    expect(await runStorage.loadState()).toEqual({ kept: true, a: 1, b: 2 });
    expect(await runStorage.loadState(['a'])).toEqual({ a: 1 });
  });

  it('merges concurrent foreach writes by index', async () => {
    const { runStorage } = storageFor(2);
    await runStorage.writeSnapshot(snapshot({ context: { input: {}, each: ok([null, null]) } }));

    await Promise.all([
      runStorage.mergeStepResult({ stepId: 'each', result: ok([1, null]), requestContext, statePatch: [set('x', 1)] }),
      runStorage.mergeStepResult({ stepId: 'each', result: ok([null, 2]), requestContext, statePatch: [set('y', 2)] }),
    ]);
    const last = await runStorage.mergeStepResult({ stepId: 'each', result: ok([1, null]), requestContext });

    expect((last?.results.each as any)?.output).toEqual([1, 2]);
    expect(await runStorage.loadSteps(['each'])).toEqual({ each: last!.results.each });
    expect(await runStorage.loadState()).toEqual({ x: 1, y: 2 });
  });

  it('writes a state patch without a step, and nothing for an empty one', async () => {
    const { store, runStorage } = storageFor(2);
    await runStorage.writeSnapshot(snapshot({ value: { n: 1 } }));
    const header = () => store.loadWorkflowRunHeader({ workflowName: 'wf', runId: 'r' });

    await runStorage.writeState({ statePatch: [set('n', 2)], requestContext });
    const { lastSeq } = (await header())!;
    await runStorage.writeState({ statePatch: [], requestContext });

    expect(await runStorage.loadState()).toEqual({ n: 2 });
    expect((await header())!.lastSeq).toBe(lastSeq);
  });

  it('returns no results for a run that isn’t stored, and nothing without a store', async () => {
    const { runStorage } = storageFor(2);
    expect(await runStorage.writeStepResult({ stepId: 'a', result: ok(1), requestContext })).toEqual({ results: {} });
    expect(await runStorage.mergeStepResult({ stepId: 'a', result: ok([1]), requestContext })).toEqual({ results: {} });
    expect(await runStorage.loadState()).toEqual({});

    const storeless = createRunStorage({ ...args(), getStore: async () => undefined });
    expect(await storeless.writeStepResult({ stepId: 'a', result: ok(1), requestContext })).toBeUndefined();
    expect(await storeless.mergeStepResult({ stepId: 'a', result: ok(1), requestContext })).toBeUndefined();
  });

  it('rejects a whole state, which would drop keys concurrent writers set', async () => {
    const { runStorage } = storageFor(2);
    await expect(
      runStorage.writeStepResult({ stepId: 'a', result: ok(1), requestContext, state: { n: 1 } }),
    ).rejects.toThrow('patch');
    await expect(runStorage.mergeStepResult({ stepId: 'a', result: ok(1), requestContext, state: {} })).rejects.toThrow(
      'patch',
    );
    await expect(runStorage.writeState({ state: { n: 1 }, requestContext })).rejects.toThrow('patch');
  });

  it('deletes the run', async () => {
    const { runStorage } = storageFor(2);
    await runStorage.writeSnapshot(snapshot());
    await runStorage.delete();
    expect(await runStorage.loadHeader()).toBeNull();
  });

  describe('a step write with a header patch', () => {
    const claim = { status: 'running' as const, activePaths: [1], expectedStatus: 'running' as const };

    /** Writes a step with the claim on a run stored as `status`, recording the store calls made. */
    async function claimOn(status: string, { inAppend }: { inAppend: boolean }) {
      const { store, runStorage } = storageFor(2);
      await runStorage.writeSnapshot(snapshot({ status }));
      vi.spyOn(store, 'supportsAppendHeaderPatch').mockReturnValue(inAppend);
      const calls: string[] = [];
      for (const method of ['appendWorkflowRunEntries', 'updateWorkflowRunHeader', 'loadWorkflowRunHeader'] as const) {
        const original = store[method].bind(store) as (...args: any[]) => any;
        vi.spyOn(store, method).mockImplementation(async (...args: any[]) => {
          calls.push(method === 'appendWorkflowRunEntries' && args[0].headerPatch ? `${method}+patch` : method);
          return original(...args);
        });
      }
      const written = await runStorage.writeStepResult({
        stepId: 'a',
        result: ok(1),
        requestContext,
        headerPatch: claim,
      });
      return {
        written,
        calls: [...calls],
        stored: await store.loadWorkflowRunHeader({ workflowName: 'wf', runId: 'r' }),
      };
    }

    it.each([
      ['running', true],
      ['canceled', false],
    ])('on a %s run, makes the old two calls where the store cannot patch in the append', async (status, applied) => {
      const one = await claimOn(status, { inAppend: true });
      const two = await claimOn(status, { inAppend: false });

      expect(one.calls).toEqual(['appendWorkflowRunEntries+patch']);
      expect(two.calls).toEqual([
        'appendWorkflowRunEntries',
        'updateWorkflowRunHeader',
        ...(applied ? [] : ['loadWorkflowRunHeader']),
      ]);
      // The same outcome either way: the step, the header, and what the caller is told.
      for (const { written, stored } of [one, two]) {
        expect(written).toEqual({
          results: { a: ok(1) },
          seq: expect.any(Number),
          header: { applied, stored: stored!.header },
        });
        expect(stored!.header).toMatchObject(applied ? { status: 'running', activePaths: [1] } : { status });
      }
      expect(one.stored!.header).toEqual(two.stored!.header);
    });

    it('reads the header again when a store that patches in the append leaves it out of its result', async () => {
      const { store, runStorage } = storageFor(2);
      await runStorage.writeSnapshot(snapshot({ status: 'success' }));
      const append = store.appendWorkflowRunEntries.bind(store);
      vi.spyOn(store, 'appendWorkflowRunEntries').mockImplementation(async args => {
        const { header: _header, ...written } = (await append(args))!;
        return written;
      });

      const written = await runStorage.writeStepResult({
        stepId: 'a',
        result: ok(1),
        requestContext,
        headerPatch: claim,
      });

      expect(written?.header).toEqual({ applied: false, stored: expect.objectContaining({ status: 'success' }) });
    });

    it('patches nothing for a run that isn’t stored', async () => {
      const { runStorage } = storageFor(2);
      expect(
        await runStorage.writeStepResult({ stepId: 'a', result: ok(1), requestContext, headerPatch: claim }),
      ).toEqual({ results: {}, header: { applied: false, stored: null } });
    });
  });
});

describe('RunStorage on storage v1', () => {
  it('writes the whole state, returning every step’s result', async () => {
    const { runStorage } = storageFor(1);
    await runStorage.writeSnapshot(snapshot({ context: { input: {}, a: ok(1) } }));

    const written = await runStorage.writeStepResult({ stepId: 'b', result: ok(2), requestContext, state: { n: 1 } });
    expect(written?.results).toMatchObject({ a: ok(1), b: ok(2) });
    expect(await runStorage.loadSteps(['b', 'missing'])).toEqual({ b: ok(2) });
    expect(await runStorage.loadState()).toEqual({ n: 1 });

    await runStorage.writeState({ state: { n: 2, m: 3 }, requestContext });
    expect(await runStorage.loadState(['n'])).toEqual({ n: 2 });
  });

  it('rejects a state patch', async () => {
    const { runStorage } = storageFor(1);
    await expect(
      runStorage.writeStepResult({ stepId: 'a', result: ok(1), requestContext, statePatch: [set('n', 1)] }),
    ).rejects.toThrow('whole state');
    await expect(runStorage.writeState({ statePatch: [set('n', 1)], requestContext })).rejects.toThrow('whole state');
  });
});

function args() {
  const store = new WorkflowsInMemory({ db: new InMemoryDB() });
  return { storageVersion: 2 as const, workflowName: 'wf', runId: 'r', getStore: async () => store };
}
