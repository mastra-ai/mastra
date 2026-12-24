import { describe, expect, it } from 'vitest';

import { MockMemory } from '../../memory/mock';
import type { Processor } from '../../processors';
import { Agent } from '../agent';
import { createSignal } from '../signals';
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

const peerIds = { messageId: 'message-1', sourcePeerId: 'peer-1' };

describe('a signal whose first delivery timed out after its run started', () => {
  it.each([
    ['the owner process', 'resendFromOwnerProcess', peerIds],
    ['another process', 'resendFromAnotherProcess', peerIds],
    ['the owner process, without peer ids', 'resendFromOwnerProcess', undefined],
    ['another process, without peer ids', 'resendFromAnotherProcess', undefined],
  ] as const)(
    'is answered once when it is sent again from %s',
    async (from, resend, attributes) => {
      const thread = await wakeThatTimesOut(`once-${from.replace(/\W+/g, '-')}`, attributes);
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

/** An owner whose runs prepare and answer when the test lets them, and a sender in another process. */
async function claimedThread(name: string, options: { prepare?: () => Promise<void> | void } = {}) {
  const pubsub = new ControlledLeasePubSub();
  const senderRuntime = new AgentThreadStreamRuntime();
  const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('answer', 'later answer');
  const id = `${name}-owner`;
  const owner = new Agent({
    id,
    name: 'Owner',
    instructions: 'Test',
    model,
    pubsub,
    memory: new MockMemory(),
    inputProcessors: [
      {
        id: 'prepare',
        async processInput({ messages }) {
          await options.prepare?.();
          return messages;
        },
      },
    ],
  });
  const sender = new Agent({
    id,
    name: 'Sender',
    instructions: 'Test',
    model: createTextStreamModel('unused'),
    pubsub,
  });
  const target = { resourceId: `${name}-user`, threadId: `${name}-thread` };
  const wake = { ...target, ifIdle: { behavior: 'wake' as const, requireClaimedOwner: true } };
  const view = await agentThreadStreamRuntime.subscribeToThread(owner, target, pubsub);
  const claim = await agentThreadStreamRuntime.claimThreadOwnership(owner, target, pubsub);
  void (async () => {
    for await (const _ of view.stream);
  })();
  type Signal = ReturnType<typeof createSignal>;
  return {
    owner,
    target,
    releaseFirst,
    getStreamCount,
    runId: () => view.activeRunId(),
    sendFromOwner: (signal: Signal) => owner.sendSignal(signal, wake).accepted,
    sendFromElsewhere: (signal: Signal) => senderRuntime.sendSignal(sender, signal, wake, pubsub).accepted,
    queueFromOwner: (signal: Signal) => owner.queueSignal(signal, target).accepted,
    async idle() {
      await waitForCondition(() => view.activeRunId() === null, 5_000);
      await pubsub.flush();
    },
    cleanup() {
      releaseFirst();
      claim.unsubscribe();
      view.unsubscribe();
    },
  };
}

function buildSignal(name: string, contents = 'the build finished', attributes?: Record<string, string>) {
  return createSignal({ id: `${name}-signal`, type: 'notification', tagName: 'notification', contents, attributes });
}

describe('a signal sent again under the same id', () => {
  it.each([
    ['sendFromOwner', peerIds],
    ['sendFromElsewhere', peerIds],
    ['sendFromOwner', undefined],
    ['sendFromElsewhere', undefined],
  ] as const)('gets the first run id while that run is still being prepared: %s', async (send, attributes) => {
    const name = `preparing-${send}-${attributes ? 'peer' : 'plain'}`;
    let finishPreparing!: () => void;
    let preparing = false;
    const prepared = new Promise<void>(resolve => (finishPreparing = resolve));
    const thread = await claimedThread(name, {
      prepare: () => {
        preparing = true;
        return prepared;
      },
    });
    try {
      const signal = buildSignal(name, undefined, attributes);
      const first = thread.sendFromElsewhere(signal);
      await waitForCondition(() => preparing, 2_000);

      const repeat = thread[send](signal);
      const early = await Promise.race([
        repeat,
        new Promise(resolve => setTimeout(() => resolve('still waiting'), 300)),
      ]);
      // Preparing the run can still fail, so the repeat is not told it was delivered yet.
      expect(early).toBe('still waiting');
      finishPreparing();
      const { runId } = (await first) as { runId: string };
      await expect(repeat).resolves.toMatchObject({ action: 'deliver', runId });

      thread.releaseFirst();
      await thread.idle();
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(thread.getStreamCount()).toBe(1);
    } finally {
      finishPreparing();
      thread.cleanup();
    }
  });

  it.each([
    ['sendFromOwner', peerIds],
    ['sendFromElsewhere', peerIds],
    ['sendFromOwner', undefined],
    ['sendFromElsewhere', undefined],
  ] as const)(
    'gets the failure when that run cannot be prepared, and can be sent again: %s',
    async (send, attributes) => {
      const name = `unprepared-${send}-${attributes ? 'peer' : 'plain'}`;
      let failPreparing!: () => void;
      let preparations = 0;
      const failed = new Promise<void>(resolve => (failPreparing = resolve));
      const thread = await claimedThread(name, {
        prepare: async () => {
          if (preparations++ > 0) return;
          await failed;
          throw new Error('could not prepare');
        },
      });
      try {
        const signal = buildSignal(name, undefined, attributes);
        const first = thread.sendFromElsewhere(signal).catch((error: Error) => error.message);
        await waitForCondition(() => preparations === 1, 2_000);
        const repeat = thread[send](signal).then(
          () => 'delivered',
          (error: Error) => error.message,
        );
        await new Promise(resolve => setTimeout(resolve, 100));
        failPreparing();
        expect(await first).toContain('Input processor error');
        expect(await repeat).toContain('Input processor error');
        expect(thread.getStreamCount()).toBe(0);

        await thread.idle();
        await thread[send](signal);
        await waitForCondition(() => thread.getStreamCount() === 1, 2_000);
        thread.releaseFirst();
        await thread.idle();
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(thread.getStreamCount()).toBe(1);
      } finally {
        failPreparing();
        thread.cleanup();
      }
    },
  );

  it.each([
    ['with peer ids', peerIds],
    ['without peer ids', undefined],
  ] as const)(
    'is answered once when a repeat also timed out while the run was prepared: %s',
    async (label, attributes) => {
      const name = `timed-out-twice-${label.replace(/ /g, '-')}`;
      let finishPreparing!: () => void;
      const prepared = new Promise<void>(resolve => (finishPreparing = resolve));
      const thread = await claimedThread(name, { prepare: () => prepared });
      try {
        const signal = buildSignal(name, undefined, attributes);
        for (let attempt = 0; attempt < 2; attempt++) {
          await expect(thread.sendFromElsewhere(signal)).rejects.toThrow('Claimed thread owner did not accept signal');
        }
        finishPreparing();
        await waitForCondition(() => thread.getStreamCount() === 1, 2_000);
        const runId = thread.runId();

        await expect(thread.sendFromElsewhere(signal)).resolves.toMatchObject({ action: 'deliver', runId });
        thread.releaseFirst();
        await thread.idle();
        await new Promise(resolve => setTimeout(resolve, 300));
        expect(thread.getStreamCount()).toBe(1);
      } finally {
        finishPreparing();
        thread.cleanup();
      }
    },
    20_000,
  );

  it('is not queued for a later run while its run is live', async () => {
    const thread = await claimedThread('queued-live');
    try {
      const signal = buildSignal('queued-live');
      await thread.sendFromElsewhere(signal);
      await waitForCondition(() => thread.getStreamCount() === 1, 2_000);

      await expect(thread.queueFromOwner(signal)).resolves.toMatchObject({ action: 'deliver', runId: thread.runId() });
      thread.releaseFirst();
      await thread.idle();
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(thread.getStreamCount()).toBe(1);
    } finally {
      thread.cleanup();
    }
  });

  it('is queued once when it is queued twice', async () => {
    const thread = await claimedThread('queued-twice');
    try {
      await thread.sendFromElsewhere(createSignal({ type: 'user', contents: 'hold the thread' }));
      await waitForCondition(() => thread.getStreamCount() === 1, 2_000);
      const signal = buildSignal('queued-twice');
      const first = await thread.queueFromOwner(signal);
      await expect(thread.queueFromOwner(signal)).resolves.toEqual(first);
      thread.releaseFirst();
      await waitForCondition(() => thread.getStreamCount() === 2, 5_000);
      await thread.idle();
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(thread.getStreamCount()).toBe(2);
    } finally {
      thread.cleanup();
    }
  });

  it.each(['sendFromOwner', 'sendFromElsewhere'] as const)(
    'is new input when a state signal has new content: %s',
    async send => {
      const name = `state-${send}`;
      const thread = await claimedThread(name);
      const state = (contents: string) =>
        createSignal({ id: `${name}-signal`, type: 'state', tagName: 'browser', contents });
      try {
        await thread.sendFromElsewhere(state('page one'));
        await waitForCondition(() => thread.getStreamCount() === 1, 2_000);

        await expect(thread[send](state('page two'))).resolves.toMatchObject({ action: 'deliver' });
        await new Promise(resolve => setTimeout(resolve, 50));
        thread.releaseFirst();

        await waitForCondition(() => thread.getStreamCount() === 2, 5_000);
        await thread.idle();
      } finally {
        thread.cleanup();
      }
    },
  );

  it.each([
    ['with peer ids', peerIds],
    ['without peer ids', undefined],
  ] as const)('starts a new run when the first failed before the model read it: %s', async (label, attributes) => {
    const name = `failed-${label.replace(/ /g, '-')}`;
    let failures = 1;
    const thread = await claimedThread(name, {
      prepare: () => {
        if (failures-- > 0) throw new Error('could not prepare');
      },
    });
    try {
      const signal = buildSignal(name, undefined, attributes);
      await thread.sendFromElsewhere(signal).catch(() => {});
      await thread.idle();
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(thread.getStreamCount()).toBe(0);

      await thread.sendFromElsewhere(signal);
      await waitForCondition(() => thread.getStreamCount() === 1, 2_000);
    } finally {
      thread.cleanup();
    }
  });

  it('is new input for a later run that reuses the run id', async () => {
    const pubsub = new ControlledLeasePubSub();
    const target = { resourceId: 'reused-run-user', threadId: 'reused-run-thread' };
    const signal = createSignal({ id: 'reused-run-signal', type: 'user-message', contents: 'the build finished' });
    const memory = new MockMemory();

    for (const turn of ['first', 'second']) {
      const { model, releaseFirst } = createBlockingFirstTextStreamModel(`${turn} answer`, `${turn} follow-up`);
      const agent = new Agent({ id: 'reused-run', name: 'Agent', instructions: 'Test', model, pubsub, memory });
      try {
        const run = await agent.stream(`${turn} question`, {
          runId: 'chosen-run-id',
          memory: { resource: target.resourceId, thread: target.threadId },
        });
        const consumed = run.consumeStream();
        await waitForCondition(() => model.doStreamCalls.length === 1, 5_000);
        await expect(agent.sendSignal(signal, target).accepted).resolves.toMatchObject({
          action: 'deliver',
          runId: 'chosen-run-id',
        });
        await pubsub.flush();
        releaseFirst();
        await consumed;
        await run._waitUntilFinished();
        await pubsub.flush();

        expect(model.doStreamCalls, `model calls of the ${turn} run`).toHaveLength(2);
      } finally {
        releaseFirst();
      }
    }
  });

  it('starts a new run when the first one completed and nothing marks it as a retry', async () => {
    const thread = await claimedThread('completed');
    try {
      const signal = buildSignal('completed');
      await thread.sendFromElsewhere(signal);
      thread.releaseFirst();
      await waitForCondition(() => thread.getStreamCount() === 1, 2_000);
      await thread.idle();

      await thread.sendFromOwner(signal);
      await waitForCondition(() => thread.getStreamCount() === 2, 2_000);
    } finally {
      thread.cleanup();
    }
  });

  it('is new input after it was cancelled in the queue of the same run', async () => {
    const thread = await claimedThread('cancelled');
    try {
      await thread.sendFromElsewhere(createSignal({ type: 'user', contents: 'hold the thread' }));
      await waitForCondition(() => thread.getStreamCount() === 1, 2_000);
      const signal = buildSignal('cancelled');
      await thread.sendFromOwner(signal);
      const { cancelledSignalIds } = await thread.owner.cancelQueuedMessages({
        ...thread.target,
        signalIds: [signal.id],
      });
      expect(cancelledSignalIds).toEqual([signal.id]);

      await thread.sendFromOwner(signal);
      thread.releaseFirst();
      await waitForCondition(() => thread.getStreamCount() === 2, 5_000);
    } finally {
      thread.cleanup();
    }
  });
});
