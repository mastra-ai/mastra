/**
 * Tests for `DurableAgent.listActiveRuns()` — the discovery API for orphaned
 * durable agent runs (issue #19056).
 *
 * These are storage-level unit tests: we seed snapshots directly into the
 * shared in-memory workflows store and assert the filtering logic. Running
 * the full durable agentic loop is unnecessary for exercising the discovery
 * contract and would drag in far more setup.
 */

import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Mastra } from '../../../mastra';
import { InMemoryStore } from '../../../storage';
import type { WorkflowRunState, WorkflowRunStatus } from '../../../workflows/types';
import { Agent } from '../../agent';
import { DurableStepIds } from '../constants';
import { createDurableAgent } from '../create-durable-agent';
import { createEventedAgent } from '../create-evented-agent';
import type { DurableAgent } from '../durable-agent';

function makeSnapshot(
  runId: string,
  status: WorkflowRunStatus,
  input: {
    agentId?: string;
    threadId?: string;
    resourceId?: string;
  },
): WorkflowRunState {
  return {
    runId,
    status,
    value: {},
    context: {
      input: {
        __workflowKind: 'durable-agent',
        runId,
        agentId: input.agentId,
        messageListState: {
          memoryInfo:
            input.threadId || input.resourceId ? { threadId: input.threadId, resourceId: input.resourceId } : null,
        },
      } as any,
    },
    activePaths: [],
    activeStepsPath: {},
    suspendedPaths: {},
    resumeLabels: {},
    serializedStepGraph: [],
    waitingPaths: {},
    timestamp: Date.now(),
  } as WorkflowRunState;
}

function makeMockModel(): LanguageModelV2 {
  return new MockLanguageModelV2({
    doStream: async () => ({
      stream: convertArrayToReadableStream([
        { type: 'text-delta', textDelta: 'ok' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 } },
      ]),
      rawCall: { rawPrompt: null, rawSettings: {} },
    }),
  }) as unknown as LanguageModelV2;
}

function createDurableWithStore(
  agentId: string,
  engine: 'durable' | 'evented',
): {
  agent: DurableAgent;
  baseAgent: Agent;
  store: InMemoryStore;
} {
  const baseAgent = new Agent({
    id: agentId,
    name: agentId,
    instructions: 'x',
    model: makeMockModel(),
  });
  const store = new InMemoryStore();
  const agent =
    engine === 'evented' ? createEventedAgent({ agent: baseAgent }) : createDurableAgent({ agent: baseAgent });
  // Registering the durable wrapper directly on Mastra invokes
  // __registerMastra, which wires storage and pubsub. This mirrors the
  // server bootstrap path used by `no-double-wrap-pubsub.test.ts`.
  void new Mastra({
    agents: { [agentId]: agent as any },
    storage: store,
  });
  return { agent, baseAgent, store };
}

async function seed(store: InMemoryStore, snapshot: WorkflowRunState, resourceId?: string, createdAt?: Date) {
  const workflows = (await store.getStore('workflows'))!;
  await workflows.persistWorkflowSnapshot({
    workflowName: DurableStepIds.AGENTIC_LOOP,
    runId: snapshot.runId,
    resourceId,
    snapshot,
    createdAt,
  });
}

describe.each(['durable', 'evented'] as const)('Agent.listActiveRuns (%s)', engine => {
  let agent: DurableAgent;
  let baseAgent: Agent;
  let store: InMemoryStore;

  beforeEach(() => {
    ({ agent, baseAgent, store } = createDurableWithStore('agent-A', engine));
  });

  it('does not give the wrapped plain agent durable discovery capability', async () => {
    await seed(store, makeSnapshot('owned', 'running', { agentId: 'agent-A' }));
    expect((await agent.listActiveRuns()).total).toBe(1);
    for (const options of [undefined, { page: -1 }, { perPage: 0 }]) {
      await expect(baseAgent.listActiveRuns(options)).rejects.toMatchObject({
        id: 'AGENT_DURABLE_METHOD_NOT_AVAILABLE',
        details: { agentId: 'agent-A', method: 'listActiveRuns' },
      });
    }
  });

  it('returns an empty result when no runs are persisted', async () => {
    const result = await agent.listActiveRuns();
    expect(result).toEqual({ runs: [], total: 0 });
  });

  it('discovers owned runs through the base Agent entry point', async () => {
    await seed(store, makeSnapshot('owned', 'running', { agentId: 'agent-A', threadId: 'thread' }));
    await seed(store, makeSnapshot('foreign', 'running', { agentId: 'agent-B', threadId: 'thread' }));

    const result = await Agent.prototype.listActiveRuns.call(agent, { threadId: 'thread', page: 0, perPage: 1 });
    expect(result.total).toBe(1);
    expect(result.runs).toEqual([
      { runId: 'owned', status: 'running', threadId: 'thread', resourceId: undefined, updatedAt: expect.any(Date) },
    ]);
  });

  it('discovers running snapshots owned by this agent', async () => {
    await seed(
      store,
      makeSnapshot('run-1', 'running', {
        agentId: 'agent-A',
        threadId: 'thread-1',
        resourceId: 'resource-1',
      }),
      'resource-1',
    );

    const { runs, total } = await agent.listActiveRuns();
    expect(total).toBe(1);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.runId).toBe('run-1');
    expect(runs[0]!.status).toBe('running');
    expect(runs[0]!.threadId).toBe('thread-1');
    expect(runs[0]!.resourceId).toBe('resource-1');
    expect(runs[0]!.updatedAt).toBeInstanceOf(Date);
  });

  it('skips snapshots owned by other agents', async () => {
    await seed(store, makeSnapshot('run-A', 'running', { agentId: 'agent-A', threadId: 't', resourceId: 'r' }), 'r');
    await seed(store, makeSnapshot('run-B', 'running', { agentId: 'agent-B', threadId: 't', resourceId: 'r' }), 'r');

    const { runs, total } = await agent.listActiveRuns();
    expect(total).toBe(1);
    expect(runs[0]!.runId).toBe('run-A');
  });

  it('skips snapshots with no agentId (default-deny)', async () => {
    await seed(
      store,
      makeSnapshot('run-orphan', 'running', {
        agentId: undefined,
        threadId: 't',
        resourceId: 'r',
      }),
      'r',
    );

    const { runs, total } = await agent.listActiveRuns();
    expect(total).toBe(0);
    expect(runs).toEqual([]);
  });

  it('does not include suspended or terminal snapshots', async () => {
    await seed(
      store,
      makeSnapshot('run-running', 'running', {
        agentId: 'agent-A',
        threadId: 't',
        resourceId: 'r',
      }),
      'r',
    );
    await seed(
      store,
      makeSnapshot('run-suspended', 'suspended', {
        agentId: 'agent-A',
        threadId: 't',
        resourceId: 'r',
      }),
      'r',
    );
    await seed(
      store,
      makeSnapshot('run-done', 'success', {
        agentId: 'agent-A',
        threadId: 't',
        resourceId: 'r',
      }),
      'r',
    );

    const { runs, total } = await agent.listActiveRuns();
    expect(total).toBe(1);
    expect(runs[0]!.runId).toBe('run-running');
  });

  it('filters by threadId', async () => {
    await seed(
      store,
      makeSnapshot('run-1', 'running', {
        agentId: 'agent-A',
        threadId: 'thread-1',
        resourceId: 'r',
      }),
      'r',
    );
    await seed(
      store,
      makeSnapshot('run-2', 'running', {
        agentId: 'agent-A',
        threadId: 'thread-2',
        resourceId: 'r',
      }),
      'r',
    );

    const { runs, total } = await agent.listActiveRuns({ threadId: 'thread-2' });
    expect(total).toBe(1);
    expect(runs[0]!.runId).toBe('run-2');
    expect(runs[0]!.threadId).toBe('thread-2');
  });

  it('filters by resourceId', async () => {
    await seed(
      store,
      makeSnapshot('run-1', 'running', {
        agentId: 'agent-A',
        threadId: 't',
        resourceId: 'resource-1',
      }),
      'resource-1',
    );
    await seed(
      store,
      makeSnapshot('run-2', 'running', {
        agentId: 'agent-A',
        threadId: 't',
        resourceId: 'resource-2',
      }),
      'resource-2',
    );

    const { runs, total } = await agent.listActiveRuns({ resourceId: 'resource-2' });
    expect(total).toBe(1);
    expect(runs[0]!.runId).toBe('run-2');
    expect(runs[0]!.resourceId).toBe('resource-2');
  });

  it('pushes the resourceId filter down to the storage query (#21844)', async () => {
    await seed(
      store,
      makeSnapshot('run-1', 'running', {
        agentId: 'agent-A',
        threadId: 't',
        resourceId: 'resource-1',
      }),
      'resource-1',
    );

    const workflows = (await store.getStore('workflows'))!;
    const spy = vi.spyOn(workflows, 'listWorkflowRuns');

    await agent.listActiveRuns({ resourceId: 'resource-1' });

    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ status: 'running', resourceId: 'resource-1' }));
  });

  it('paginates when both perPage and page are provided', async () => {
    for (let i = 0; i < 5; i++) {
      await seed(
        store,
        makeSnapshot(`run-${i}`, 'running', {
          agentId: 'agent-A',
          threadId: 't',
          resourceId: 'r',
        }),
        'r',
      );
    }

    const first = await agent.listActiveRuns({ perPage: 2, page: 0 });
    const second = await agent.listActiveRuns({ perPage: 2, page: 1 });
    const third = await agent.listActiveRuns({ perPage: 2, page: 2 });

    expect(first.total).toBe(5);
    expect(first.runs).toHaveLength(2);
    expect(second.runs).toHaveLength(2);
    expect(third.runs).toHaveLength(1);
    const seen = new Set([
      ...first.runs.map(r => r.runId),
      ...second.runs.map(r => r.runId),
      ...third.runs.map(r => r.runId),
    ]);
    expect(seen.size).toBe(5);
  });

  it('fetches candidates from storage in bounded batches instead of one unbounded call', async () => {
    // 250 runs, one second apart, spanning three 100-row storage batches. Interleave runs owned
    // by another agent so app-level filtering is exercised across batches.
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    for (let i = 0; i < 250; i++) {
      await seed(
        store,
        makeSnapshot(`run-${i}`, 'running', {
          agentId: i % 5 === 0 ? 'agent-B' : 'agent-A',
          threadId: 't',
          resourceId: 'r',
        }),
        'r',
        new Date(start + i * 1000),
      );
    }

    const workflows = (await store.getStore('workflows'))!;
    const spy = vi.spyOn(workflows, 'listWorkflowRuns');

    const { runs, total } = await agent.listActiveRuns();
    expect(total).toBe(200);
    expect(runs).toHaveLength(200);

    // `pending` runs first (a start no worker took yet is active too), then `running` runs, in bounded batches.
    const calls = spy.mock.calls.map(([args]) => args!);
    expect(calls[0]).toMatchObject({ status: 'pending', perPage: 100, page: 0 });
    expect(calls.slice(1).length).toBeGreaterThanOrEqual(3);
    for (const call of calls.slice(1)) expect(call).toMatchObject({ status: 'running', perPage: 100 });
    // Runs spread over time never need the check for skipped runs.
    expect(calls.some(call => call.summary)).toBe(false);
  });

  it('pages filtered results across storage batches while counting matches beyond the requested page', async () => {
    for (let i = 0; i < 250; i++) {
      await seed(
        store,
        makeSnapshot(`run-${i}`, 'running', {
          agentId: i % 5 === 0 ? 'agent-B' : 'agent-A',
          threadId: i % 3 === 0 ? 'other-thread' : 'target-thread',
          resourceId: 'r',
        }),
        'r',
      );
    }

    const all = await agent.listActiveRuns({ threadId: 'target-thread', resourceId: 'r' });
    expect(all.total).toBe(133);
    const seen: string[] = [];
    for (let page = 0; page < 9; page++) {
      const result = await agent.listActiveRuns({ threadId: 'target-thread', resourceId: 'r', perPage: 17, page });
      expect(result.total).toBe(all.total);
      expect(result.runs).toEqual(all.runs.slice(page * 17, (page + 1) * 17));
      seen.push(...result.runs.map(run => run.runId));
    }
    expect(seen).toEqual(all.runs.map(run => run.runId));

    // Pagination is enabled only when both options are present.
    expect(await agent.listActiveRuns({ threadId: 'target-thread', perPage: 17 })).toEqual(all);
    expect(await agent.listActiveRuns({ threadId: 'target-thread', page: 2 })).toEqual(all);
  });

  // An evented start is stored `pending`, marked as started, until a worker takes it; a run only created is not.
  it('lists a pending run whose start was written, and not one that was only created', async () => {
    await seed(store, { ...makeSnapshot('started', 'pending', { agentId: 'agent-A' }), startRequested: true });
    await seed(store, { ...makeSnapshot('created', 'pending', { agentId: 'agent-A' }), context: {} as any });

    const { runs } = await agent.listActiveRuns();
    expect(runs.map(run => run.runId)).toEqual(['started']);
  });

  it('does not loop when the storage adapter ignores pagination', async () => {
    for (let i = 0; i < 150; i++) {
      await seed(
        store,
        makeSnapshot(`run-${i}`, 'running', { agentId: 'agent-A', threadId: 't', resourceId: 'r' }),
        'r',
      );
    }

    const workflows = (await store.getStore('workflows'))!;
    const original = workflows.listWorkflowRuns.bind(workflows);
    // Simulate an adapter that returns the full result set regardless of
    // perPage/page.
    const spy = vi
      .spyOn(workflows, 'listWorkflowRuns')
      .mockImplementation(args => original({ ...args, perPage: undefined, page: undefined }));

    const { runs, total } = await agent.listActiveRuns();
    expect(total).toBe(150);
    expect(runs).toHaveLength(150);
    // One call per active status, `running` and `pending`.
    expect(spy).toHaveBeenCalledTimes(2);
  });

  describe('when runs change status while the storage scan pages', () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');

    // Seeds `count` running runs, `run-0` oldest, one second apart.
    async function seedRunning(count: number) {
      for (let i = 0; i < count; i++) {
        await seed(
          store,
          makeSnapshot(`run-${i}`, 'running', { agentId: 'agent-A', threadId: 't', resourceId: 'r' }),
          'r',
          new Date(base + i * 1000),
        );
      }
    }

    // Runs `change` once, right after the first storage batch (of `status`, when given) is read.
    async function afterFirstBatch(change: () => Promise<void>, status?: WorkflowRunStatus) {
      const workflows = (await store.getStore('workflows'))!;
      const original = workflows.listWorkflowRuns.bind(workflows);
      let changed = false;
      vi.spyOn(workflows, 'listWorkflowRuns').mockImplementation(async args => {
        const result = await original(args);
        if (!changed && (!status || args?.status === status)) {
          changed = true;
          await change();
        }
        return result;
      });
    }

    it('still lists a run that stays running when an earlier-listed run finishes', async () => {
      await seedRunning(101);
      // The newest run, listed in the first batch, finishes before the second batch is read.
      await afterFirstBatch(
        () =>
          seed(store, makeSnapshot('run-100', 'success', { agentId: 'agent-A', threadId: 't', resourceId: 'r' }), 'r'),
        'running',
      );

      const { runs, total } = await agent.listActiveRuns();
      const ids = runs.map(run => run.runId);
      expect(ids).toContain('run-0');
      expect(new Set(ids).size).toBe(ids.length);
      expect(total).toBe(101);
    });

    it('reads past a full first page when a run finishes before the count', async () => {
      await seedRunning(101);
      // Adapters count in a separate query after the rows; a listed run finishing in between lowers `total` to 100.
      const workflows = (await store.getStore('workflows'))!;
      const original = workflows.listWorkflowRuns.bind(workflows);
      let changed = false;
      vi.spyOn(workflows, 'listWorkflowRuns').mockImplementation(async args => {
        const result = await original(args);
        if (!changed && args?.status === 'running') {
          changed = true;
          await seed(
            store,
            makeSnapshot('run-100', 'success', { agentId: 'agent-A', threadId: 't', resourceId: 'r' }),
            'r',
          );
          return { ...result, total: result.total - 1 };
        }
        return result;
      });

      const ids = (await agent.listActiveRuns()).runs.map(run => run.runId);
      expect(ids).toContain('run-0');
      expect(new Set(ids).size).toBe(ids.length);
    });

    it('does not list a run twice when a new run starts', async () => {
      await seedRunning(101);
      await afterFirstBatch(
        () =>
          seed(
            store,
            makeSnapshot('run-new', 'running', { agentId: 'agent-A', threadId: 't', resourceId: 'r' }),
            'r',
            new Date(base + 1_000_000),
          ),
        'running',
      );

      const { runs, total } = await agent.listActiveRuns();
      const ids = runs.map(run => run.runId);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(101);
      expect(total).toBe(101);
    });

    it('lists a pending run that starts running between the pending and running scans', async () => {
      await seed(store, { ...makeSnapshot('flip', 'pending', { agentId: 'agent-A' }), startRequested: true });
      await afterFirstBatch(() => seed(store, makeSnapshot('flip', 'running', { agentId: 'agent-A' })));

      const { runs, total } = await agent.listActiveRuns();
      expect(runs.map(run => run.runId)).toEqual(['flip']);
      expect(total).toBe(1);
    });

    // More than one batch of runs within a millisecond or two can't be bounded by `createdAt`; a listed run finishing
    // must not shift a still-running one past the next page, even when a run of the same millisecond starts running
    // in its place and the number of running runs stays the same.
    it.each([
      // [label, runs created per millisecond, running batch after which a listed run finishes, a pending run starts,
      //  older runs created a second apart before them, adapter reads only 10 rows when `perPage` is omitted]
      ['runs created within one millisecond', [101], 1, false, 0, false],
      ['runs created within two adjacent milliseconds', [51, 50], 2, false, 0, false],
      ['a pending run of the same millisecond starting in its place', [101], 1, true, 0, false],
      ['older runs spread out after them', [150], 1, false, 150, false],
      // Like DynamoDB.
      ['an adapter that reads 10 rows when perPage is omitted', [101], 1, false, 0, true],
    ])(
      'still lists every run that stays running when a listed run finishes, with %s',
      async (_, counts, finishAfter, pendingStarts, older, defaultsToTen) => {
        const stillRunning: string[] = [];
        for (let i = 0; i < older; i++) {
          const runId = `run-older-${i}`;
          await seed(
            store,
            makeSnapshot(runId, 'running', { agentId: 'agent-A', threadId: 't', resourceId: 'r' }),
            'r',
            new Date(base - (i + 1) * 1000),
          );
          stillRunning.push(runId);
        }
        for (const [ms, count] of counts.entries()) {
          for (let i = 0; i < count; i++) {
            const runId = `run-${ms}-${i}`;
            await seed(
              store,
              makeSnapshot(runId, 'running', { agentId: 'agent-A', threadId: 't', resourceId: 'r' }),
              'r',
              new Date(base + ms),
            );
            stillRunning.push(runId);
          }
        }
        // Seeded last, so it sorts after every running run of its millisecond once it starts.
        if (pendingStarts) {
          await seed(
            store,
            makeSnapshot('run-pending', 'pending', { agentId: 'agent-A', threadId: 't', resourceId: 'r' }),
            'r',
            new Date(base),
          );
        }
        const workflows = (await store.getStore('workflows'))!;
        const original = workflows.listWorkflowRuns.bind(workflows);
        const listed = new Set<string>();
        let finished: string | undefined;
        let batches = 0;
        vi.spyOn(workflows, 'listWorkflowRuns').mockImplementation(async args => {
          const result = await original(
            defaultsToTen && args?.perPage === undefined ? { ...args, perPage: 10, page: 0 } : args,
          );
          if (args?.status === 'running') {
            for (const run of result.runs) listed.add(run.runId);
            if (++batches === finishAfter) {
              finished = [...listed][0]!;
              await seed(
                store,
                makeSnapshot(finished, 'success', { agentId: 'agent-A', threadId: 't', resourceId: 'r' }),
                'r',
              );
              if (pendingStarts) {
                await seed(
                  store,
                  makeSnapshot('run-pending', 'running', { agentId: 'agent-A', threadId: 't', resourceId: 'r' }),
                  'r',
                );
              }
            }
          }
          return result;
        });

        const { runs } = await agent.listActiveRuns();
        const ids = runs.map(run => run.runId);
        expect(finished).toBeDefined();
        expect(new Set(ids).size).toBe(ids.length);
        // The finished run, and the run that started mid-scan, may be listed or not depending on when they were read;
        // every run that stayed running must be.
        const changed = [finished, 'run-pending'];
        expect(ids.filter(id => !changed.includes(id)).sort()).toEqual(
          stillRunning.filter(id => !changed.includes(id)).sort(),
        );
      },
    );

    it('lists every run when more than one batch shares a creation time', async () => {
      for (let i = 0; i < 250; i++) {
        await seed(
          store,
          makeSnapshot(`run-${i}`, 'running', { agentId: 'agent-A', threadId: 't', resourceId: 'r' }),
          'r',
          new Date(base),
        );
      }
      const workflows = (await store.getStore('workflows'))!;
      const spy = vi.spyOn(workflows, 'listWorkflowRuns');

      const { runs, total } = await agent.listActiveRuns();
      expect(new Set(runs.map(run => run.runId)).size).toBe(250);
      expect(total).toBe(250);
      // The tied window is paged 100 full rows at a time, then checked with one summary read of the window.
      const running = spy.mock.calls.map(([args]) => args!).filter(args => args.status === 'running');
      expect(running.filter(args => !args.summary).map(args => [args.perPage, args.page])).toEqual([
        [100, 0],
        [100, 1],
        [100, 2],
      ]);
      expect(running.filter(args => args.summary).map(args => args.perPage)).toEqual([1, false]);
    });

    it('keeps offset paging alone, with no full read of a tied window, when the adapter ignores summary', async () => {
      for (let i = 0; i < 250; i++) {
        await seed(
          store,
          makeSnapshot(`run-${i}`, 'running', { agentId: 'agent-A', threadId: 't', resourceId: 'r' }),
          'r',
          new Date(base),
        );
      }
      const workflows = (await store.getStore('workflows'))!;
      const original = workflows.listWorkflowRuns.bind(workflows);
      const spy = vi
        .spyOn(workflows, 'listWorkflowRuns')
        .mockImplementation(async args => original({ ...args, summary: undefined }));

      const { runs, total } = await agent.listActiveRuns();
      expect(new Set(runs.map(run => run.runId)).size).toBe(250);
      expect(total).toBe(250);
      // Only the one-row check that shows the adapter returns full snapshots; the window isn't read whole.
      const calls = spy.mock.calls.map(([args]) => args!);
      expect(calls.filter(args => args.summary).map(args => args.perPage)).toEqual([1]);
      expect(calls.every(args => args.perPage !== undefined)).toBe(true);
    });

    it('lists every run when the adapter does not order runs newest first', async () => {
      await seedRunning(250);
      const workflows = (await store.getStore('workflows'))!;
      const original = workflows.listWorkflowRuns.bind(workflows);
      // Like an adapter that pages in its own index order: oldest first here.
      vi.spyOn(workflows, 'listWorkflowRuns').mockImplementation(async ({ perPage, page, ...args } = {}) => {
        const all = await original(args);
        const ordered = [...all.runs].reverse();
        const start = (page as number) * (perPage as number);
        return { runs: ordered.slice(start, start + (perPage as number)), total: all.total };
      });

      const { runs, total } = await agent.listActiveRuns();
      expect(new Set(runs.map(run => run.runId)).size).toBe(250);
      expect(total).toBe(250);
    });

    it('lists every run when an oldest-first adapter returns a first batch sharing one creation time', async () => {
      // The oldest 100 runs share a creation time; the 150 newer ones come after them, oldest first.
      for (let i = 0; i < 250; i++) {
        await seed(
          store,
          makeSnapshot(`run-${i}`, 'running', { agentId: 'agent-A', threadId: 't', resourceId: 'r' }),
          'r',
          new Date(base + Math.max(0, i - 99) * 1000),
        );
      }
      const workflows = (await store.getStore('workflows'))!;
      const original = workflows.listWorkflowRuns.bind(workflows);
      vi.spyOn(workflows, 'listWorkflowRuns').mockImplementation(async ({ perPage, page, ...args } = {}) => {
        const all = await original(args);
        const ordered = [...all.runs].reverse();
        const start = (page as number) * (perPage as number);
        return { runs: ordered.slice(start, start + (perPage as number)), total: all.total };
      });

      const { runs, total } = await agent.listActiveRuns();
      expect(new Set(runs.map(run => run.runId)).size).toBe(250);
      expect(total).toBe(250);
    });
  });

  it('rejects invalid perPage', async () => {
    await expect(agent.listActiveRuns({ perPage: 0 })).rejects.toThrow(/perPage to be a positive integer/);
    await expect(agent.listActiveRuns({ perPage: 1.5 })).rejects.toThrow(/perPage to be a positive integer/);
  });

  it('rejects invalid page', async () => {
    await expect(agent.listActiveRuns({ page: -1 })).rejects.toThrow(/page to be a non-negative integer/);
    await expect(agent.listActiveRuns({ page: 1.5 })).rejects.toThrow(/page to be a non-negative integer/);
  });

  it('throws a helpful error when no storage is registered', async () => {
    const baseAgent = new Agent({
      id: 'unbound',
      name: 'Unbound Agent',
      instructions: 'x',
      model: makeMockModel(),
    });
    const unboundAgent =
      engine === 'evented' ? createEventedAgent({ agent: baseAgent }) : createDurableAgent({ agent: baseAgent });
    await expect(unboundAgent.listActiveRuns()).rejects.toThrow(/requires storage/);
    await expect(unboundAgent.listActiveRuns()).rejects.toMatchObject({
      id: 'DURABLE_AGENT_LIST_ACTIVE_RUNS_NO_STORAGE',
      details: { agentName: 'Unbound Agent' },
    });
    // Invalid options still take precedence over missing storage, and errors use the display name, not the id.
    await expect(unboundAgent.listActiveRuns({ perPage: 0 })).rejects.toMatchObject({
      id: 'DURABLE_AGENT_LIST_ACTIVE_RUNS_INVALID_PER_PAGE',
      message: 'DurableAgent "Unbound Agent" listActiveRuns() requires perPage to be a positive integer.',
      details: { agentName: 'Unbound Agent', perPage: 0 },
    });
    await expect(unboundAgent.listActiveRuns({ page: -1 })).rejects.toMatchObject({
      id: 'DURABLE_AGENT_LIST_ACTIVE_RUNS_INVALID_PAGE',
      message: 'DurableAgent "Unbound Agent" listActiveRuns() requires page to be a non-negative integer.',
      details: { agentName: 'Unbound Agent', page: -1 },
    });
  });
});
