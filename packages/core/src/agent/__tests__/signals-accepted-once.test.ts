import { describe, expect, it } from 'vitest';

import { MockMemory } from '../../memory/mock';
import type { Processor } from '../../processors';
import { createSignal } from '../signals';
import { Agent } from '../agent';
import { AgentThreadStreamRuntime, agentThreadStreamRuntime } from '../thread-stream-runtime';
import {
  ControlledLeasePubSub,
  createBlockingFirstTextStreamModel,
  createTextStreamModel,
  waitForCondition,
} from './signals-test-utils';

/**
 * A sender in another process wakes the thread's owner, and the owner is still
 * preparing the run when the sender's acceptance window closes. The sender
 * reports a failure and the signal is sent again with the same id, while the run
 * the first attempt started is answering it.
 */
async function wakeThatTimesOut(name: string, attributes?: Record<string, string>) {
  const pubsub = new ControlledLeasePubSub();
  const senderRuntime = new AgentThreadStreamRuntime();
  let finishPreparing!: () => void;
  const prepared = new Promise<void>(resolve => (finishPreparing = resolve));
  const slowPreparation: Processor = {
    id: 'slow-preparation',
    async processInput({ messages }) {
      await prepared;
      return messages;
    },
  };
  const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('answer', 'second answer');
  const owner = new Agent({
    id: `${name}-owner`,
    name: 'Owner',
    instructions: 'Test',
    model,
    pubsub,
    memory: new MockMemory(),
    inputProcessors: [slowPreparation],
  });
  const sender = new Agent({
    id: `${name}-owner`,
    name: 'Sender',
    instructions: 'Test',
    model: createTextStreamModel('unused'),
    pubsub,
  });
  const target = { resourceId: `${name}-user`, threadId: `${name}-thread` };
  const signal = createSignal({
    id: `${name}-signal`,
    type: 'notification',
    tagName: 'notification',
    contents: 'the build finished',
    attributes,
  });
  const wake = { ...target, ifIdle: { behavior: 'wake' as const, requireClaimedOwner: true } };

  const ownerView = await agentThreadStreamRuntime.subscribeToThread(owner, target, pubsub);
  const senderView = await senderRuntime.subscribeToThread(sender, target, pubsub);
  const claim = await agentThreadStreamRuntime.claimThreadOwnership(owner, target, pubsub);
  void (async () => {
    for await (const _ of ownerView.stream);
  })();
  void (async () => {
    for await (const _ of senderView.stream);
  })();

  const firstAttempt = await senderRuntime.sendSignal(sender, signal, wake, pubsub).accepted.then(
    () => 'accepted',
    (error: Error) => error.message,
  );
  finishPreparing();
  await waitForCondition(() => getStreamCount() === 1, 5_000);
  await pubsub.flush();

  return {
    firstAttempt,
    getStreamCount,
    runId: () => ownerView.activeRunId(),
    resendFromOwnerProcess: () => owner.sendSignal(signal, wake).accepted,
    resendFromAnotherProcess: () => senderRuntime.sendSignal(sender, signal, wake, pubsub).accepted,
    async finish() {
      // Let a resend reach the run before it ends.
      await pubsub.flush();
      releaseFirst();
      await waitForCondition(() => ownerView.activeRunId() === null, 5_000);
      await pubsub.flush();
    },
    cleanup() {
      releaseFirst();
      claim.unsubscribe();
      ownerView.unsubscribe();
      senderView.unsubscribe();
    },
  };
}

describe('a signal whose first delivery timed out after its run started', () => {
  it.each(['resendFromOwnerProcess', 'resendFromAnotherProcess'] as const)(
    'is answered once when it is sent again: %s',
    async resend => {
      const thread = await wakeThatTimesOut(`once-${resend}`, { messageId: 'message-1', sourcePeerId: 'peer-1' });
      try {
        // The sender is told the delivery failed, although the owner started the run for it.
        expect(thread.firstAttempt).toContain('Claimed thread owner did not accept signal');
        const runId = thread.runId();
        expect(runId).toBeTruthy();

        await expect(thread[resend]()).resolves.toMatchObject({ action: 'deliver', runId });
        await thread.finish();
        // A second answer starts after the first run ends, so give it time to show up.
        await new Promise(resolve => setTimeout(resolve, 300));

        expect(thread.getStreamCount()).toBe(1);
      } finally {
        thread.cleanup();
      }
    },
    20_000,
  );
});
