/**
 * After a storage-backed run ends here, the runtime keeps listening on its thread while the run's worker may still
 * take the thread lease back, which it can while storage shows a live claim for the run. Stores whose run-fencing
 * probe answers asynchronously, as MongoDB's does, are read through the answer, not the pending probe.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.MASTRA_AGENT_THREAD_LEASE_TTL_MS = '60';
  process.env.MASTRA_AGENT_THREAD_LEASE_RENEW_INTERVAL_MS = '20';
});

import { InMemoryDB } from '../../storage/domains/inmemory-db';
import { InMemoryMemory } from '../../storage/domains/memory/inmemory';
import type { Agent } from '../agent';
import { AgentThreadStreamRuntime } from '../thread-stream-runtime';
import { ControlledLeasePubSub, createFakeThreadRun } from './signals-test-utils';

const resourceId = 'ended-run-probe-resource';
const threadId = 'ended-run-probe-thread';
const key = `${resourceId}\u0000${threadId}`;

/** A storage-backed run that ends here, on a workflows store whose run-fencing probe is `supportsRunFencing`. */
async function endStoredRun(supportsRunFencing: () => Promise<boolean>) {
  const pubsub = new ControlledLeasePubSub();
  const runtime = new AgentThreadStreamRuntime();
  const workflows = { supportsRunFencing: vi.fn(supportsRunFencing), getRunOwnership: vi.fn(async () => null) };
  const mastra = { getStorage: () => ({ getStore: async () => workflows }) };
  const agent = {
    id: 'ended-run-probe-agent',
    stream: vi.fn(),
    getMastraInstance: () => mastra,
  } as unknown as Agent<any, any, any, any>;
  const memory = new InMemoryMemory({ db: new InMemoryDB() });
  await memory.saveThread({ thread: { id: threadId, resourceId, createdAt: new Date(), updatedAt: new Date() } });
  await memory.setSignalRun({ threadId, runId: 'ended-run' });
  let finish!: () => void;
  const finished = new Promise<void>(resolve => (finish = resolve));
  pubsub.owners.set(key, 'ended-run');
  runtime.registerRun(
    agent,
    createFakeThreadRun('ended-run', finished),
    { memory: { resource: resourceId, thread: threadId } } as any,
    pubsub,
    { signalsStore: { store: memory, threadId, resourceId } } as any,
  );
  await pubsub.flush();
  finish();
  return workflows;
}

describe('the lease check of a storage-backed run that ended here', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => void unhandled.push(reason);
  beforeAll(() => void process.on('unhandledRejection', onUnhandled));
  afterAll(() => void process.off('unhandledRejection', onUnhandled));
  afterEach(() => {
    unhandled.length = 0;
  });

  it('reads no claim when an asynchronous probe says the store has no run fencing', async () => {
    const workflows = await endStoredRun(async () => false);

    await vi.waitFor(() => expect(workflows.supportsRunFencing).toHaveBeenCalled());
    // Past several checks: a listener still waiting would have probed again.
    await new Promise(resolve => setTimeout(resolve, 300));

    expect(workflows.getRunOwnership).not.toHaveBeenCalled();
    expect(workflows.supportsRunFencing).toHaveBeenCalledTimes(1);
  });

  it('keeps listening when the probe fails, without an unhandled rejection', async () => {
    const workflows = await endStoredRun(async () => {
      throw new Error('the store is unreachable');
    });

    // A failed read proves nothing about the claim, so the run may still hold the lease and the check runs again.
    await vi.waitFor(() => expect(workflows.supportsRunFencing.mock.calls.length).toBeGreaterThanOrEqual(2), {
      timeout: 1_000,
    });
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(unhandled).toEqual([]);
    expect(workflows.getRunOwnership).not.toHaveBeenCalled();

    // Once the store answers, the next check releases the listener and stops checking.
    workflows.supportsRunFencing.mockImplementation(async () => false);
    const callsBeforeAnswer = workflows.supportsRunFencing.mock.calls.length;
    await vi.waitFor(() => expect(workflows.supportsRunFencing.mock.calls.length).toBeGreaterThan(callsBeforeAnswer), {
      timeout: 1_000,
    });
    const callsAfterRelease = workflows.supportsRunFencing.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(workflows.supportsRunFencing).toHaveBeenCalledTimes(callsAfterRelease);
  });
});
