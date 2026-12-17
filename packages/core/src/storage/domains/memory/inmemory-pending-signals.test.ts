import { describe, expect, it } from 'vitest';
import type { MastraDBMessage } from '../../../memory/types';
import { InMemoryDB } from '../inmemory-db';
import { InMemoryMemory } from './inmemory';

// No public method returns a row's stored thread or resource, so these read the maps.
describe('InMemoryMemory pending-signal rows', () => {
  it('keeps a signal under the pending id, then the taken id, without a resource, until the save', async () => {
    const db = new InMemoryDB();
    const memory = new InMemoryMemory({ db });
    const thread = { id: 'thread-1', resourceId: 'resource-1', createdAt: new Date(), updatedAt: new Date() };
    await memory.saveThread({ thread });
    await memory.setSignalRun({ threadId: thread.id, runId: 'run-1' });
    const message = {
      id: 'signal-1',
      threadId: thread.id,
      resourceId: thread.resourceId,
      role: 'signal',
      createdAt: new Date(),
      content: { format: 2, parts: [{ type: 'text', text: 'hello' }] },
    } as MastraDBMessage;
    const stored = () => {
      const { thread_id, resourceId } = db.messages.get(message.id)!;
      return { thread_id, resourceId };
    };

    expect(await memory.enqueuePendingSignal({ message, toRunId: 'run-1' })).toBe('accepted');
    expect(stored()).toEqual({ thread_id: 'mastra-queue:pending:thread-1', resourceId: null });

    await memory.claimPendingSignals({ threadId: thread.id, runId: 'run-1', consumedIds: [] });
    expect(stored()).toEqual({ thread_id: 'mastra-queue:taken:thread-1', resourceId: null });

    await memory.saveMessages({ messages: [message] });
    expect(stored()).toEqual({ thread_id: 'thread-1', resourceId: 'resource-1' });
  });

  // A process whose store predates queued rows clears the signal run on close without releasing
  // them, leaving a queued row under a thread with no run.
  it("releases a queued row left under a thread without a signal run to the next run's claim", async () => {
    const db = new InMemoryDB();
    const memory = new InMemoryMemory({ db });
    const thread = { id: 'thread-1', resourceId: 'resource-1', createdAt: new Date(), updatedAt: new Date() };
    await memory.saveThread({ thread });
    await memory.setSignalRun({ threadId: thread.id, runId: 'run-1' });
    const message = {
      id: 'signal-1',
      threadId: thread.id,
      resourceId: thread.resourceId,
      role: 'signal',
      createdAt: new Date(),
      content: { format: 2, parts: [{ type: 'text', text: 'hello' }] },
    } as MastraDBMessage;
    expect(await memory.enqueuePendingSignal({ message, queued: true })).toBe('accepted');
    db.signalRunIds.delete(thread.id);
    expect(db.messages.get(message.id)!.thread_id).toBe('mastra-queue:queued:thread-1');

    await memory.setSignalRun({ threadId: thread.id, runId: 'run-2' });

    expect(db.messages.get(message.id)!.thread_id).toBe('mastra-queue:pending:thread-1');
    const claimed = await memory.claimPendingSignals({ threadId: thread.id, runId: 'run-2', consumedIds: [] });
    expect(claimed.map(row => row.id)).toEqual([message.id]);
  });

  // A writer that predates executions changes only the signal run and leaves the execution behind.
  it('ignores an execution left behind for a run that is no longer the signal run', async () => {
    const db = new InMemoryDB();
    const memory = new InMemoryMemory({ db });
    const thread = { id: 'thread-1', resourceId: 'resource-1', createdAt: new Date(), updatedAt: new Date() };
    await memory.saveThread({ thread });
    const execution = { runId: 'run-1', agentId: 'agent', generation: 1, ownerId: 'owner', state: 'active' as const };
    await memory.transitionThreadExecution({ ...scope(thread), expected: null, next: execution });

    db.signalRunIds.delete(thread.id);
    expect(await memory.getThreadExecution(scope(thread))).toEqual({ status: 'found', current: { kind: 'idle' } });

    db.signalRunIds.set(thread.id, 'run-2');
    expect(await memory.getThreadExecution(scope(thread))).toEqual({
      status: 'found',
      current: { kind: 'legacy', runId: 'run-2' },
    });
    expect(await memory.transitionThreadExecution({ ...scope(thread), expected: execution, next: null })).toMatchObject(
      { status: 'conflict' },
    );
    expect(db.signalRunIds.get(thread.id)).toBe('run-2');
  });
});

const scope = (thread: { id: string; resourceId: string }) => ({ threadId: thread.id, resourceId: thread.resourceId });
