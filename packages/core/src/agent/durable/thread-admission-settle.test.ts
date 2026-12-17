import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import type { ThreadExecution } from '../../storage';
import { InMemoryStore } from '../../storage/mock';
import { Agent } from '../agent';
import { MASTRA_DURABLE_EXECUTIONS_KEY } from '../request-context-snapshot';
import { createSignal } from '../signals';
import { DurableStepIds } from './constants';
import { stopAbandonedDurableExecution } from './evented-execution';

// An evented run whose root terminal delivery ran out of retries is settled by nobody: the worker that gives up on it
// must give its thread back too, exactly as the execution it was, with what the run consumed.

const AGENT_ID = 'support-agent';

describe('an abandoned evented run gives its admitted thread back', () => {
  let mastra: Mastra | undefined;
  afterEach(async () => {
    await mastra?.shutdown?.();
  });

  async function setUp() {
    const storage = new InMemoryStore();
    const memory = new MockMemory({ storage });
    const agent = new Agent({ id: AGENT_ID, name: AGENT_ID, instructions: 'help', model: 'openai/gpt-4o', memory });
    mastra = new Mastra({ storage, logger: false, agents: { [AGENT_ID]: agent } });
    const store = (await storage.getStore('memory'))!;
    const workflows = (await storage.getStore('workflows'))!;
    const threadId = randomUUID();
    const resourceId = 'customer-1';
    await store.saveThread({
      thread: { id: threadId, resourceId, title: '', createdAt: new Date(), updatedAt: new Date() },
    });
    return { mastra, store, workflows, threadId, resourceId };
  }

  const terminal = (
    runId: string,
    execution: ThreadExecution,
    threadId: string,
    resourceId: string,
    consumed: string[],
  ) => ({
    type: 'workflow.fail',
    runId,
    data: {
      workflowId: DurableStepIds.AGENTIC_LOOP,
      requestContext: {
        [MASTRA_DURABLE_EXECUTIONS_KEY]: {
          [runId]: { executionId: execution.ownerId, agentId: AGENT_ID, generation: execution.generation },
        },
      },
      stepResults: {
        input: {
          runId,
          agentId: AGENT_ID,
          threadAdmission: true,
          signalsStored: true,
          state: { threadId, resourceId },
        },
        __state: { consumedSignalIds: consumed },
      },
    },
  });

  it('closes its own execution and settles only what it consumed', async () => {
    const { mastra, store, workflows, threadId, resourceId } = await setUp();
    const claim = await workflows.claimRunOwnership({ runId: 'run-1', ownerId: 'worker', leaseMs: 60_000 });
    const execution: ThreadExecution = {
      runId: 'run-1',
      agentId: AGENT_ID,
      generation: claim.record!.generation,
      ownerId: 'worker',
      state: 'active',
    };
    await store.transitionThreadExecution({ threadId, resourceId, expected: null, next: execution });
    for (const id of ['answered', 'unanswered']) {
      const signal = createSignal({ id, type: 'user-message', contents: id });
      await store.enqueuePendingSignal({ message: signal.toDBMessage({ threadId, resourceId }), toRunId: 'run-1' });
    }
    await store.claimPendingSignals({ threadId, runId: 'run-1', consumedIds: [], execution });

    await stopAbandonedDurableExecution(
      mastra,
      terminal('run-1', execution, threadId, resourceId, ['answered']) as any,
      false,
    );

    expect(await store.getThreadExecution({ threadId, resourceId })).toEqual({
      status: 'found',
      current: { kind: 'idle' },
    });
    const next: ThreadExecution = { ...execution, runId: 'run-2', ownerId: 'next' };
    await store.transitionThreadExecution({ threadId, resourceId, expected: null, next });
    const pending = await store.claimPendingSignals({ threadId, runId: 'run-2', consumedIds: [], execution: next });
    expect(pending.map(row => row.id)).toEqual(['unanswered']);
  });

  it("a stale segment's abandoned terminal leaves the run that holds the thread now alone", async () => {
    const { mastra, store, threadId, resourceId } = await setUp();
    const stale: ThreadExecution = {
      runId: 'run-1',
      agentId: AGENT_ID,
      generation: 1,
      ownerId: 'old',
      state: 'active',
    };
    const successor: ThreadExecution = {
      runId: 'run-2',
      agentId: AGENT_ID,
      generation: 1,
      ownerId: 'new',
      state: 'active',
    };
    await store.transitionThreadExecution({ threadId, resourceId, expected: null, next: successor });

    await stopAbandonedDurableExecution(mastra, terminal('run-1', stale, threadId, resourceId, []) as any, false);

    expect(await store.getThreadExecution({ threadId, resourceId })).toEqual({
      status: 'found',
      current: { kind: 'managed', execution: successor },
    });
  });
});
