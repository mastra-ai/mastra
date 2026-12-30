import { expect, it, vi } from 'vitest';

import { Agent } from '../../agent';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { AgentController } from '../agent-controller';
import type { ControllerRunBinding } from '../worker-run-binding';

// COR-1718: an evented run rebuilds its controller context on every step. While the run's scope is
// held, later steps reuse the view the first one built, and the thread row that view was checked
// against is not read again. The check that the thread belongs to the binding's resource still runs
// for any binding the held view was not built for, and for every restore without a held scope.
it('reads the thread once per held run scope and still rejects a foreign resource or a missing thread', async () => {
  const storage = new InMemoryStore();
  const memory = new MockMemory({ storage });
  const agent = new Agent({ id: 'agent', name: 'Agent', instructions: 'Help.', model: 'openai/gpt-4o-mini', memory });
  const controller = new AgentController({
    id: 'controller',
    storage,
    agent,
    modes: [{ id: 'build', name: 'Build', default: true, defaultModelId: 'openai/gpt-4o-mini' }],
  });
  const mastra = new Mastra({ agents: { agent }, agentControllers: { controller }, storage, logger: false });
  const binding: ControllerRunBinding = {
    controllerId: controller.id,
    agentId: agent.id,
    sessionId: 'session',
    ownerId: 'owner',
    resourceId: 'resource',
    threadId: 'thread',
    modeId: 'build',
  };
  /** Restore the controller context the way the evented step executor does for one step of `runId`. */
  const restore = (runId: string, overrides: Partial<ControllerRunBinding> = {}) =>
    controller.__restoreWorkerRequestContext(
      new RequestContext(),
      { ...binding, ...overrides },
      new AbortController().signal,
      runId,
    );
  try {
    await memory.createThread({ threadId: 'thread', resourceId: 'resource' });
    const threads = (await storage.getStore('memory'))!;
    const reads = vi.spyOn(threads, 'getThreadById');

    // Held the way the evented processor holds it for a run on a pubsub that crosses processes.
    mastra.__createRunScope('held');
    try {
      await restore('held');
      expect(reads).toHaveBeenCalled();
      reads.mockClear();

      await restore('held');
      expect(reads).not.toHaveBeenCalled();

      // The restore's own error: a later layer also rejects a foreign resource, and the message
      // shows the held view was not reused for a binding it was not built for.
      const rejected = 'Cannot restore controller context for this durable run';
      await expect(restore('held', { resourceId: 'other-resource' })).rejects.toThrow(rejected);
      await expect(restore('held', { threadId: 'other-thread' })).rejects.toThrow(rejected);

      // Last in this block: a restore for another session replaces the held view.
      reads.mockClear();
      await restore('held', { sessionId: 'other-session' });
      expect(reads).toHaveBeenCalled();
    } finally {
      mastra.__releaseRunScope('held');
    }

    reads.mockClear();
    await restore('unheld');
    expect(reads).toHaveBeenCalled();

    await threads.deleteThread({ threadId: 'thread' });
    await expect(restore('unheld')).rejects.toThrow('Cannot restore controller context for this durable run');
  } finally {
    await mastra.shutdown();
  }
});
