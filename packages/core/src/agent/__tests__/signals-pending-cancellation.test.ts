import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { EventEmitterPubSub } from '../../events/event-emitter';
import { MockMemory } from '../../memory/mock';
import { Agent } from '../agent';
import { AGENT_LEASE_RENEW_INTERVAL_MS } from '../run-ownership';
import { createSignal } from '../signals';
import { AgentThreadStreamRuntime, agentThreadStreamRuntime } from '../thread-stream-runtime';
import { agentThreadStreamTopicForKey } from '../thread-stream-topic';
import {
  createTextStreamModel,
  createBlockingFirstTextStreamModel,
  nextTick,
  ControlledLeasePubSub,
  createFakeThreadRun,
} from './signals-test-utils';

// Turn ordering here relies on message-history's 10ms pause after each save; keep real waits.
beforeAll(() => {
  vi.stubEnv('MASTRA_TEST_FAST_WAITS', '0');
});
afterAll(() => {
  vi.unstubAllEnvs();
});

describe('Agent signals: pending cancellation', () => {
  beforeEach(() => {
    agentThreadStreamRuntime.resetForTests();
  });

  describe('thread-scoped pending signal cancellation', () => {
    it.each(['live', 'retained'] as const)('does not report completed %s observer input as cancelled', async mode => {
      const scope = { resourceId: 'completed-observer', threadId: 'completed-observer' };
      const pubsub = new ControlledLeasePubSub();
      const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'done');
      const agent = new Agent({ id: 'completed-observer', name: 'Observer', model, instructions: 'Test', pubsub });
      const follower = new AgentThreadStreamRuntime();
      let observer = mode === 'live' ? await follower.subscribeToThread(agent, scope, pubsub) : undefined;
      try {
        const first = await agent.stream('initial', { memory: { resource: scope.resourceId, thread: scope.threadId } });
        await vi.waitFor(() => expect(getStreamCount()).toBe(1));
        const signal = agent.sendSignal({ type: 'user-message', contents: 'already answered' }, scope);
        await signal.accepted;
        releaseFirst();
        await first.text;
        await vi.waitFor(() => expect(getStreamCount()).toBe(2));
        await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
        observer ??= await follower.subscribeToThread(agent, scope, pubsub);
        await pubsub.flush();
        await nextTick();
        expect(await follower.cancelQueuedMessages(agent, { ...scope, signalIds: [signal.signal.id] }, pubsub)).toEqual(
          {
            cancelledSignalIds: [],
          },
        );
        expect(pubsub.publishedData.filter(data => data.type === 'signals-cancelled')).toEqual([
          { type: 'signals-cancelled', signalIds: [signal.signal.id] },
        ]);
      } finally {
        observer?.unsubscribe();
        releaseFirst();
      }
    });

    it('queues a retained signal this runtime only forwarded when it later owns the run', async () => {
      const scope = { resourceId: 'forwarded-replay', threadId: 'forwarded-replay' };
      const pubsub = new ControlledLeasePubSub();
      const topic = `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`;
      const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'follow-up');
      const agent = new Agent({ id: 'forwarded-replay', name: 'Forwarded', instructions: 'Test', model, pubsub });
      try {
        const first = await agent.stream('initial', { memory: { resource: scope.resourceId, thread: scope.threadId } });
        await vi.waitFor(() => expect(getStreamCount()).toBe(1));
        const ownSourceId = pubsub.publishedData.find(data => typeof data.sourceId === 'string')?.sourceId;
        expect(ownSourceId).toBeTypeOf('string');
        // Retained replay of a signal this runtime forwarded to a previous owner (lease-lost path)
        // and therefore never queued locally.
        const signal = createSignal({ id: 'forwarded-n2', type: 'user-message', contents: 'forwarded notification' });
        await pubsub.publish(topic, {
          type: 'signal-enqueued',
          data: {
            type: 'signal-enqueued',
            runId: first.runId,
            sourceId: ownSourceId,
            signal: signal.toDataPart().data,
          },
        });
        await pubsub.flush();
        await nextTick();
        releaseFirst();
        await first.text;
        await vi.waitFor(() => expect(getStreamCount()).toBe(2));
        await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
        expect(JSON.stringify(model.doStreamCalls[1]?.prompt).split('forwarded notification')).toHaveLength(2);
      } finally {
        releaseFirst();
      }
    });

    it('does not re-queue the echo of a signal this runtime queued locally', async () => {
      const scope = { resourceId: 'local-echo', threadId: 'local-echo' };
      const pubsub = new ControlledLeasePubSub();
      const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'follow-up');
      const agent = new Agent({ id: 'local-echo', name: 'Echo', instructions: 'Test', model, pubsub });
      try {
        const first = await agent.stream('initial', { memory: { resource: scope.resourceId, thread: scope.threadId } });
        await vi.waitFor(() => expect(getStreamCount()).toBe(1));
        await agent.sendSignal({ type: 'user-message', contents: 'local follow-up' }, scope).accepted;
        await pubsub.flush();
        await nextTick();
        releaseFirst();
        await first.text;
        await vi.waitFor(() => expect(getStreamCount()).toBe(2));
        await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
        expect(getStreamCount()).toBe(2);
        expect(JSON.stringify(model.doStreamCalls[1]?.prompt).split('local follow-up')).toHaveLength(2);
      } finally {
        releaseFirst();
      }
    });

    it.each([false, true])(
      'keeps cancellation ahead of delayed enqueue retries with initial delivery=%s',
      async delivered => {
        const scope = { resourceId: 'retry-cancel', threadId: 'retry-cancel' };
        const pubsub = new ControlledLeasePubSub();
        const topic = `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`;
        const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'survivor');
        const agent = new Agent({ id: 'retry-cancel', name: 'Retry', instructions: 'Test', model, pubsub });
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
          release = resolve;
        });
        const first = await agent.stream('initial', { memory: { resource: scope.resourceId, thread: scope.threadId } });
        await vi.waitFor(() => expect(getStreamCount()).toBe(1));
        const signal = createSignal({ id: 'delayed-retry', type: 'user-message', contents: 'cancelled retry input' });
        const enqueue = {
          type: 'signal-enqueued',
          data: { type: 'signal-enqueued', runId: first.runId, sourceId: 'remote', signal: signal.toDataPart().data },
        };
        const registration = pubsub.publishedData.find(
          data => data.type === 'run-registered' && data.runId === first.runId,
        );
        const readOwner = vi.spyOn(pubsub, 'getLeaseOwner').mockImplementationOnce(async () => {
          await gate;
          return undefined;
        });
        try {
          if (delivered) {
            await pubsub.publish(topic, enqueue);
            await pubsub.flush();
            await nextTick();
          }
          // Hold a real control handler while cancellation and a Redis-style republished retry arrive.
          // Only a clearing abort reads the lease, so that is the request that can be held.
          await pubsub.publish(topic, {
            type: 'run-abort-requested',
            data: {
              type: 'run-abort-requested',
              runId: first.runId,
              streamId: registration.streamId,
              clearPendingSignals: true,
            },
          });
          await vi.waitFor(() => expect(readOwner).toHaveBeenCalled());
          await pubsub.publish(topic, {
            type: 'signals-cancelled',
            data: { type: 'signals-cancelled', signalIds: [signal.id] },
          });
          await pubsub.publish(topic, { ...enqueue, deliveryAttempt: 2 });
          await pubsub.flush();
          release();
          await nextTick();
          expect(await agent.cancelQueuedMessages({ ...scope, signalIds: [signal.id] })).toEqual({
            cancelledSignalIds: [],
          });
          await agent.queueMessage('surviving retry input', scope).accepted;
          releaseFirst();
          await first.text;
          await vi.waitFor(() => expect(getStreamCount()).toBe(2));
          await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
          expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('surviving retry input');
          expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).not.toContain('cancelled retry input');
          await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(0));
        } finally {
          release();
          releaseFirst();
          readOwner.mockRestore();
        }
      },
    );

    it.each([false, true])('preserves in-flight remote input during handoff with observer=%s', async observed => {
      const scope = { resourceId: 'transfer-ingress', threadId: 'transfer-ingress' };
      const pubsub = new ControlledLeasePubSub();
      const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'next');
      const agent = new Agent({ id: 'transfer-ingress', name: 'Transfer', model, pubsub, instructions: 'Test' });
      const subscription = observed ? await agent.subscribeToThread(scope) : undefined;
      let entered!: () => void;
      const entering = new Promise<void>(resolve => {
        entered = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      let deliver!: () => void;
      const delivery = new Promise<void>(resolve => {
        deliver = resolve;
      });
      let sending!: () => void;
      const sent = new Promise<void>(resolve => {
        sending = resolve;
      });
      const publish = pubsub.publish.bind(pubsub);
      vi.spyOn(pubsub, 'publish').mockImplementation(async (topic, event) => {
        if (event.data?.type === 'signal-enqueued' && event.data.signal.contents === 'late forwarded input') {
          sending();
          await delivery;
        }
        await publish(topic, event);
      });
      const remote = new AgentThreadStreamRuntime();
      try {
        const first = await agent.stream('initial', { memory: { resource: scope.resourceId, thread: scope.threadId } });
        await vi.waitFor(() => expect(getStreamCount()).toBe(1));
        await agent.sendSignal({ type: 'user-message', contents: 'followup' }, scope).accepted;
        const forwarded = remote.sendSignal(
          agent,
          { type: 'user-message', contents: 'late forwarded input' },
          scope,
          pubsub,
        );
        await sent;
        pubsub.transferLeaseWait = gate;
        pubsub.onTransferLease = entered;
        agent.abortThreadStream(scope);
        releaseFirst();
        await first.text;
        await entering;
        deliver();
        await forwarded.accepted;
        await pubsub.flush();
        await nextTick();
        release();
        await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
        expect(JSON.stringify(model.doStreamCalls.slice(1))).toContain('late forwarded input');
      } finally {
        deliver();
        release();
        releaseFirst();
        subscription?.unsubscribe();
      }
    });

    it('releases follower control after observed work finishes and the last observer disconnects', async () => {
      const scope = { resourceId: 'observed-copy', threadId: 'observed-copy' };
      const topic = `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`;
      const pubsub = new ControlledLeasePubSub();
      const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'next');
      const agent = new Agent({ id: 'observed-copy', name: 'Copy', model, pubsub, instructions: 'Test' });
      const followerRuntime = new AgentThreadStreamRuntime();
      const follower = await followerRuntime.subscribeToThread(agent, scope, pubsub);
      try {
        const first = await agent.stream('initial', { memory: { resource: scope.resourceId, thread: scope.threadId } });
        await vi.waitFor(() => expect(getStreamCount()).toBe(1));
        await agent.sendSignal({ type: 'user-message', contents: 'already consumed input' }, scope).accepted;
        await pubsub.flush();
        await nextTick();
        releaseFirst();
        await first.text;
        await vi.waitFor(() => expect(getStreamCount()).toBe(2));
        await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(2));
        follower.unsubscribe();
        await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(0));
      } finally {
        releaseFirst();
        follower.unsubscribe();
      }
    });
    it.each([false, true])(
      'does not execute retained observer history after listener recreation with new runtime=%s',
      async newRuntime => {
        const scope = { resourceId: 'retained-lifetime', threadId: 'retained-lifetime' };
        const topic = `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`;
        const pubsub = new ControlledLeasePubSub();
        const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'next');
        const agent = new Agent({ id: 'retained-lifetime', name: 'Retained', model, pubsub, instructions: 'Test' });
        const options = { memory: { resource: scope.resourceId, thread: scope.threadId } };
        const first = await agent.stream('initial', options);
        await vi.waitFor(() => expect(getStreamCount()).toBe(1));
        await agent.sendSignal({ type: 'user-message', contents: 'already executed' }, scope).accepted;
        const cancelled = createSignal({ type: 'user-message', contents: 'already cancelled' });
        await pubsub.publish(topic, {
          type: 'signal-enqueued',
          data: {
            type: 'signal-enqueued',
            runId: first.runId,
            signal: cancelled.toDataPart().data,
            sourceId: 'foreign',
          },
        });
        await pubsub.flush();
        await nextTick();
        expect((await agent.cancelQueuedMessages({ ...scope, signalIds: [cancelled.id] })).cancelledSignalIds).toEqual([
          cancelled.id,
        ]);
        releaseFirst();
        await first.text;
        await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(0));
        const runtime = newRuntime ? new AgentThreadStreamRuntime() : agentThreadStreamRuntime;
        for (let lifetime = 0; lifetime < 2; lifetime++) {
          const subscription = await runtime.subscribeToThread(agent, scope, pubsub);
          const runId = `fresh-run-${lifetime}`;
          try {
            await runtime.waitForCrossAgentThreadRun(agent, { ...options, runId }, pubsub);
            await pubsub.flush();
            await nextTick();
            expect(runtime.drainPendingSignals(runId, pubsub, 'pre-run')).toEqual([]);
            expect(runtime.drainPendingSignals(runId, pubsub)).toEqual([]);
          } finally {
            runtime.releaseThreadRunReservation(runId, pubsub);
            subscription.unsubscribe();
          }
          await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(0));
        }
        expect(getStreamCount()).toBe(2);
      },
    );

    it('does not readmit consumed or cancelled input on duplicate control delivery', async () => {
      const scope = { resourceId: 'duplicate-control', threadId: 'duplicate-control' };
      const topic = `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`;
      const pubsub = new ControlledLeasePubSub();
      const runtime = new AgentThreadStreamRuntime();
      const agent = new Agent({
        id: 'duplicate-control',
        name: 'Duplicate',
        instructions: 'Test',
        model: createTextStreamModel('unused'),
        pubsub,
      });
      const runId = 'duplicate-run';
      await runtime.waitForCrossAgentThreadRun(
        agent,
        { runId, memory: { resource: scope.resourceId, thread: scope.threadId } },
        pubsub,
      );
      try {
        for (const cancel of [false, true]) {
          const signal = createSignal({ type: 'user-message', contents: 'once' });
          const event = {
            type: 'signal-enqueued',
            data: { type: 'signal-enqueued', runId, sourceId: 'foreign', signal: signal.toDataPart().data },
          };
          await pubsub.publish(topic, event);
          await pubsub.flush();
          await nextTick();
          if (cancel)
            expect(
              (await runtime.cancelQueuedMessages(agent, { ...scope, signalIds: [signal.id] }, pubsub))
                .cancelledSignalIds,
            ).toEqual([signal.id]);
          else expect(runtime.drainPendingSignals(runId, pubsub).map(entry => entry.id)).toEqual([signal.id]);
          await pubsub.publish(topic, event);
          await pubsub.flush();
          await nextTick();
          expect(runtime.drainPendingSignals(runId, pubsub)).toEqual([]);
        }
      } finally {
        runtime.releaseThreadRunReservation(runId, pubsub);
      }
      await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(0));
    });

    it('receives remote input without observers and cleans up without replaying it into later runs', async () => {
      const scope = { resourceId: 'control-user', threadId: 'control-thread' };
      const topic = `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`;
      const pubsub = new ControlledLeasePubSub();
      const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'next');
      const agent = new Agent({ id: 'control-owner', name: 'Control', instructions: 'Test', model, pubsub });
      const options = { memory: { resource: scope.resourceId, thread: scope.threadId } };
      try {
        const first = await agent.stream('initial', options);
        await vi.waitFor(() => expect(getStreamCount()).toBe(1));
        expect(pubsub.subscriberCount(topic)).toBe(1);
        const signal = createSignal({ type: 'user-message', contents: 'remote input exactly once' });
        await pubsub.publish(topic, {
          type: 'signal-enqueued',
          data: { type: 'signal-enqueued', runId: first.runId, sourceId: 'remote', signal: signal.toDataPart().data },
        });
        await pubsub.flush();
        await nextTick();
        releaseFirst();
        await first.text;
        await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(0));
        expect(getStreamCount()).toBe(2);
        expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('remote input exactly once');
        const next = await agent.stream('new request', options);
        await next.text;
        await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(0));
        expect(getStreamCount()).toBe(3);
        expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).not.toContain('remote input exactly once');
      } finally {
        releaseFirst();
      }
    });

    it.each(['success', 'failure'] as const)(
      'cancels remote pre-run input without observers and cleans up on preparation %s',
      async outcome => {
        const scope = { resourceId: 'prepare-control-user', threadId: 'prepare-control-thread' };
        const topic = `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`;
        const pubsub = new ControlledLeasePubSub();
        const model = createTextStreamModel('answer');
        let entered!: () => void;
        let release!: () => void;
        const preparing = new Promise<void>(resolve => {
          entered = resolve;
        });
        const gate = new Promise<void>(resolve => {
          release = resolve;
        });
        const agent = new Agent({
          id: 'prepare-control',
          name: 'Prepare',
          model,
          pubsub,
          instructions: async () => {
            entered();
            await gate;
            if (outcome === 'failure') throw new Error('Preparation failed');
            return 'Test';
          },
        });
        const starting = agent.stream('initial', { memory: { resource: scope.resourceId, thread: scope.threadId } });
        void starting.catch(() => {});
        try {
          await preparing;
          expect(pubsub.subscriberCount(topic)).toBe(1);
          const pending = agent.sendSignal({ type: 'user-message', contents: 'cancel before registration' }, scope);
          await pending.accepted;
          await pubsub.publish(topic, {
            type: 'signals-cancelled',
            data: { type: 'signals-cancelled', signalIds: [pending.signal.id] },
          });
          await pubsub.flush();
          await nextTick();
          expect(await agent.cancelQueuedMessages({ ...scope, signalIds: [pending.signal.id] })).toEqual({
            cancelledSignalIds: [],
          });
          release();
          if (outcome === 'failure') await expect(starting).rejects.toThrow('Preparation failed');
          else {
            await (
              await starting
            ).text;
            expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).not.toContain('cancel before registration');
          }
          await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(0));
        } finally {
          release();
        }
      },
    );

    it('keeps control listening while suspended without observers and releases it after resume', async () => {
      const scope = { resourceId: 'suspended-control-user', threadId: 'suspended-control-thread' };
      const topic = `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`;
      const pubsub = new ControlledLeasePubSub();
      const runtime = new AgentThreadStreamRuntime();
      const agent = new Agent({
        id: 'suspended-control',
        name: 'Suspended',
        instructions: 'Test',
        model: createTextStreamModel('unused'),
        pubsub,
      });
      const runId = 'suspended-control-run';
      let finish!: () => void;
      const finished = new Promise<void>(resolve => {
        finish = resolve;
      });
      const output = createFakeThreadRun(runId, finished);
      output.status = 'suspended';
      output.fullStream = new ReadableStream({
        start(controller) {
          controller.enqueue({
            type: 'tool-call-approval',
            runId,
            payload: { toolCallId: 'approval', toolName: 'test' },
          });
          controller.close();
        },
      });
      const options = { memory: { resource: scope.resourceId, thread: scope.threadId } };
      await runtime.registerRun(agent, output, options, pubsub);
      await vi.waitFor(() => expect(runtime.getResumableThreadRun({ ...scope, runId }, pubsub)).toBeDefined());
      finish();
      await vi.waitFor(() => expect(pubsub.publishedData.some(data => data.type === 'run-suspended')).toBe(true));
      expect(pubsub.subscriberCount(topic)).toBe(1);
      const pending = runtime.queueMessage(agent, 'cancel behind approval', scope, pubsub);
      await pending.accepted;
      await pubsub.publish(topic, {
        type: 'signals-cancelled',
        data: { type: 'signals-cancelled', signalIds: [pending.signal.id] },
      });
      await pubsub.flush();
      await nextTick();
      expect(await runtime.cancelQueuedMessages(agent, { ...scope, signalIds: [pending.signal.id] }, pubsub)).toEqual({
        cancelledSignalIds: [],
      });
      expect(pubsub.subscriberCount(topic)).toBe(1);
      await runtime.registerRun(agent, createFakeThreadRun(runId, Promise.resolve()), options, pubsub);
      await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(0));
    });

    it('waits for the control subscription before preparing a run and recovers from subscription failure', async () => {
      const scope = { resourceId: 'ready-user', threadId: 'ready-thread' };
      const pubsub = new ControlledLeasePubSub();
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const subscribeNormally = pubsub.subscribe.bind(pubsub);
      const subscribe = vi.spyOn(pubsub, 'subscribe').mockImplementationOnce(async (topic, callback) => {
        await subscribeNormally(topic, callback);
        await gate;
        throw new Error('Subscription unavailable');
      });
      const instructions = vi.fn(() => 'Test');
      const agent = new Agent({
        id: 'ready-control',
        name: 'Ready',
        instructions,
        model: createTextStreamModel('answer'),
        pubsub,
      });
      const options = { memory: { resource: scope.resourceId, thread: scope.threadId } };
      const starting = agent.stream('initial', options);
      void starting.catch(() => {});
      try {
        await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(1));
        expect(instructions).not.toHaveBeenCalled();
        release();
        await expect(starting).rejects.toThrow('Subscription unavailable');
        expect(
          pubsub.subscriberCount(
            `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`,
          ),
        ).toBe(0);
        subscribe.mockRestore();
        await expect((await agent.stream('retry', options)).text).resolves.toBe('answer');
      } finally {
        release();
        subscribe.mockRestore();
      }
    });

    it.each(
      (['connected', 'absent', 'disconnected'] as const).flatMap(observer =>
        [false, true].map(localCopy => ({ observer, localCopy })),
      ),
    )(
      'propagates requested IDs with owner observer $observer and local copy $localCopy without cancelling survivors',
      async ({ observer, localCopy }) => {
        const scope = { resourceId: 'propagate-user', threadId: 'propagate-thread' };
        const pubsub = new ControlledLeasePubSub();
        const followerRuntime = new AgentThreadStreamRuntime();
        const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'survivor answer');
        const agent = new Agent({
          id: 'propagate-agent',
          name: 'Propagation',
          instructions: 'Test',
          model,
          memory: new MockMemory(),
          pubsub,
        });
        const owner = observer === 'absent' ? undefined : await agent.subscribeToThread(scope);
        const follower = await followerRuntime.subscribeToThread(agent, scope, pubsub);
        try {
          const first = await agent.stream('initial', {
            memory: { resource: scope.resourceId, thread: scope.threadId },
          });
          await vi.waitFor(() => expect(getStreamCount()).toBe(1));
          await pubsub.flush();
          await vi.waitFor(() => expect(follower.activeRunId()).toBe(first.runId));
          const removed = localCopy
            ? followerRuntime.queueMessage(agent, 'cancelled remote input', scope, pubsub)
            : agent.sendSignal({ type: 'user-message', contents: 'cancelled remote input' }, scope);
          await removed.accepted;
          // Model a pending copy routed to the execution owner, not an observer-only history entry.
          if (localCopy)
            await pubsub.publish(
              `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`,
              {
                type: 'signal-enqueued',
                data: {
                  type: 'signal-enqueued',
                  runId: first.runId,
                  signal: removed.signal.toDataPart().data,
                  sourceId: 'follower',
                },
              },
            );
          const ownerOnly = agent.queueMessage('cancelled owner-only input', scope);
          await ownerOnly.accepted;
          const survivor = agent.queueMessage('surviving input', scope);
          await survivor.accepted;
          await pubsub.flush();
          await nextTick();
          if (observer === 'disconnected') owner?.unsubscribe();
          // Requested remote-only IDs are published but never included in the local result.
          expect(
            await followerRuntime.cancelQueuedMessages(
              agent,
              { ...scope, signalIds: [removed.signal.id, removed.signal.id, ownerOnly.signal.id, 'missing'] },
              pubsub,
            ),
          ).toEqual({ cancelledSignalIds: localCopy ? [removed.signal.id] : [] });
          await pubsub.flush();
          await nextTick();
          expect(pubsub.publishedData.filter(data => data.type === 'signals-cancelled')).toEqual([
            { type: 'signals-cancelled', signalIds: [removed.signal.id, ownerOnly.signal.id, 'missing'] },
          ]);
          expect(
            await agent.cancelQueuedMessages({ ...scope, signalIds: [removed.signal.id, ownerOnly.signal.id] }),
          ).toEqual({
            cancelledSignalIds: [],
          });
          releaseFirst();
          await first.text;
          await vi.waitFor(() => expect(getStreamCount()).toBe(2));
          await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
          const prompt = JSON.stringify(model.doStreamCalls[1]?.prompt);
          expect(prompt).toContain('surviving input');
          expect(prompt).not.toContain('cancelled remote input');
          expect(prompt).not.toContain('cancelled owner-only input');
          expect(getStreamCount()).toBe(2);
        } finally {
          releaseFirst();
          owner?.unsubscribe();
          follower.unsubscribe();
        }
      },
    );

    it.each([false, true])(
      'applies ordered cancellation events with retained replay=%s and duplicate subscribers',
      async replay => {
        const scope = { resourceId: 'replay-cancel-user', threadId: 'replay-cancel-thread' };
        const pubsub = new ControlledLeasePubSub();
        const runtime = new AgentThreadStreamRuntime();
        const agent = new Agent({
          id: 'replay-cancel-agent',
          name: 'Replay cancellation',
          instructions: 'Test',
          model: createTextStreamModel('unused'),
          pubsub,
        });
        const topic = `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`;
        const subscriptions: Array<Awaited<ReturnType<typeof runtime.subscribeToThread>>> = [];
        const subscribe = async () => {
          await runtime.waitForCrossAgentThreadRun(
            agent,
            { runId: 'queued-run', memory: { resource: scope.resourceId, thread: scope.threadId } },
            pubsub,
          );
          subscriptions.push(await runtime.subscribeToThread(agent, scope, pubsub));
          subscriptions.push(await runtime.subscribeToThread(agent, scope, pubsub));
        };
        try {
          if (!replay) await subscribe();
          for (const preRun of [true, false]) {
            const signal = createSignal({ id: `cancel-replay-${preRun}`, type: 'user-message', contents: 'cancel' });
            await pubsub.publish(topic, {
              type: 'signal-enqueued',
              data: {
                type: 'signal-enqueued',
                runId: 'queued-run',
                signal: signal.toDataPart().data,
                sourceId: 'remote',
                preRun,
              },
            });
          }
          const event = {
            type: 'signals-cancelled',
            data: { type: 'signals-cancelled', signalIds: ['cancel-replay-true', 'cancel-replay-false', 'missing'] },
          };
          await pubsub.publish(topic, event);
          await pubsub.publish(topic, event);
          const marker = createSignal({ id: 'after-cancellation', type: 'user-message', contents: 'keep' });
          await pubsub.publish(topic, {
            type: 'signal-enqueued',
            data: {
              type: 'signal-enqueued',
              runId: 'queued-run',
              signal: marker.toDataPart().data,
              sourceId: 'remote',
            },
          });
          await pubsub.flush();
          if (replay) await subscribe();
          await nextTick();
          expect(
            await runtime.cancelQueuedMessages(
              agent,
              { ...scope, signalIds: ['cancel-replay-true', 'cancel-replay-false'] },
              pubsub,
            ),
          ).toEqual({ cancelledSignalIds: [] });
          expect(pubsub.publishedData.filter(data => data.type === 'signals-cancelled')).toHaveLength(3);
          expect(await runtime.cancelQueuedMessages(agent, { ...scope, signalIds: [marker.id] }, pubsub)).toEqual({
            cancelledSignalIds: [marker.id],
          });
        } finally {
          runtime.releaseThreadRunReservation('queued-run', pubsub);
          subscriptions.forEach(subscription => subscription.unsubscribe());
        }
      },
    );

    it('notifies idle queue observers once when remote cancellation is delivered twice', async () => {
      const scope = { resourceId: 'remote-count-user', threadId: 'remote-count-thread' };
      const pubsub = new ControlledLeasePubSub();
      const runtime = new AgentThreadStreamRuntime();
      const agent = new Agent({
        id: 'remote-count-agent',
        name: 'Remote count',
        instructions: 'Test',
        model: createTextStreamModel('unused'),
        pubsub,
      });
      await runtime.registerRun(
        agent,
        createFakeThreadRun('remote-count-run', new Promise<void>(() => {})),
        { memory: { resource: scope.resourceId, thread: scope.threadId } },
        pubsub,
      );
      const subscription = await runtime.subscribeToThread(agent, scope, pubsub);
      const counts: number[] = [];
      const unsubscribe = runtime.subscribeThreadEvents(agent, scope, event => counts.push(event.count), pubsub);
      try {
        const queued = runtime.queueMessage(agent, 'cancel remote idle input', scope, pubsub);
        await queued.accepted;
        expect(counts).toEqual([0, 1]);
        const topic = `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`;
        const event = { type: 'signals-cancelled', data: { type: 'signals-cancelled', signalIds: [queued.signal.id] } };
        await pubsub.publish(topic, event);
        await pubsub.publish(topic, event);
        await pubsub.flush();
        await nextTick();
        expect(counts).toEqual([0, 1, 0]);
        expect(pubsub.publishedData.filter(data => data.type === 'signals-cancelled')).toHaveLength(2);
        expect(await runtime.cancelQueuedMessages(agent, { ...scope, signalIds: [queued.signal.id] }, pubsub)).toEqual({
          cancelledSignalIds: [],
        });
      } finally {
        unsubscribe();
        subscription.unsubscribe();
      }
    });

    it('preserves a queued continuation when clear-on-abort removes pending and idle signals', async () => {
      const scope = { resourceId: 'clear-continuation-user', threadId: 'clear-continuation-thread' };
      const pubsub = new ControlledLeasePubSub();
      const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel(
        'first',
        'continuation answer',
      );
      const memory = new MockMemory();
      const agent = new Agent({
        id: 'clear-continuation',
        name: 'Clear continuation',
        instructions: 'Test',
        model,
        memory,
        pubsub,
      });
      const subscription = await agent.subscribeToThread(scope);
      try {
        const first = await agent.stream('initial', { memory: { resource: scope.resourceId, thread: scope.threadId } });
        await vi.waitFor(() => expect(getStreamCount()).toBe(1));
        await agent.sendSignal({ type: 'user-message', contents: 'cleared pending input' }, scope).accepted;
        await agent.queueMessage('cleared idle input', scope).accepted;
        agentThreadStreamRuntime.continueWithMessages(agent, 'surviving continuation', scope, pubsub);
        expect(subscription.abort({ clearPendingSignals: true })).toBe(true);
        releaseFirst();
        await first.text;
        await vi.waitFor(() => expect(getStreamCount()).toBe(2));
        await vi.waitFor(() => expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined());
        const prompt = JSON.stringify(model.doStreamCalls[1]?.prompt);
        expect(prompt).toContain('surviving continuation');
        expect(prompt).not.toContain('cleared pending input');
        expect(prompt).not.toContain('cleared idle input');
        const { messages } = await memory.recall(scope);
        expect(messages.at(-1)).toMatchObject({
          role: 'assistant',
          content: {
            parts: expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'continuation answer' })]),
          },
        });
        expect(getStreamCount()).toBe(2);
      } finally {
        releaseFirst();
        subscription.unsubscribe();
      }
    });

    it.each(['local', 'remote'] as const)(
      'clears requeued input via %s cancellation without observers or an active run',
      async origin => {
        const scope = { resourceId: 'inactive-clear-user', threadId: 'inactive-clear-thread' };
        const pubsub = new ControlledLeasePubSub();
        const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'new answer');
        let preparations = 0;
        const agent = new Agent({
          id: 'inactive-clear',
          name: 'Inactive clear',
          model,
          memory: new MockMemory(),
          pubsub,
          instructions: () => {
            if (++preparations === 2) throw new Error('Queued preparation failed');
            return 'Test';
          },
        });
        const topic = `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`;
        try {
          const first = await agent.stream('initial', {
            memory: { resource: scope.resourceId, thread: scope.threadId },
          });
          await vi.waitFor(() => expect(getStreamCount()).toBe(1));
          const pending = agent.sendSignal({ type: 'user-message', contents: 'requeued input to clear' }, scope);
          await pending.accepted;
          expect(agent.abortThreadStream(scope)).toBe(true);
          releaseFirst();
          await first.text;
          await vi.waitFor(() =>
            expect(
              pubsub.publishedData.some(data => data.type === 'run-failed' && data.error.includes('requeued')),
            ).toBe(true),
          );
          await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
          expect(pubsub.subscriberCount(topic)).toBe(1);
          if (origin === 'remote') {
            await pubsub.publish(topic, {
              type: 'signals-cancelled',
              data: { type: 'signals-cancelled', signalIds: [pending.signal.id] },
            });
            await pubsub.flush();
            await nextTick();
            expect(await agent.cancelQueuedMessages({ ...scope, signalIds: [pending.signal.id] })).toEqual({
              cancelledSignalIds: [],
            });
          }
          expect(agent.abortThreadStream({ ...scope, clearPendingSignals: true })).toBe(false);
          await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(0));
          const next = await agent.stream('new input', {
            memory: { resource: scope.resourceId, thread: scope.threadId },
          });
          await next.text;
          expect(getStreamCount()).toBe(2);
          expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('new input');
          expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).not.toContain('requeued input to clear');
          await vi.waitFor(() =>
            expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined(),
          );
          await vi.waitFor(() => expect(pubsub.subscriberCount(topic)).toBe(0));
        } finally {
          releaseFirst();
        }
      },
    );

    it('ignores remote clear after ownership changes during lease verification', async () => {
      const scope = { resourceId: 'stale-clear-user', threadId: 'stale-clear-thread' };
      const key = `${scope.resourceId}\u0000${scope.threadId}`;
      const pubsub = new ControlledLeasePubSub();
      const owner = new AgentThreadStreamRuntime();
      const follower = new AgentThreadStreamRuntime();
      const agent = new Agent({
        id: 'stale-clear',
        name: 'Stale clear',
        instructions: 'Test',
        model: createTextStreamModel('unused'),
        memory: new MockMemory(),
        pubsub,
      });
      const local = await owner.subscribeToThread(agent, scope, pubsub);
      const remote = await follower.subscribeToThread(agent, scope, pubsub);
      let finish!: () => void;
      const finished = new Promise<void>(resolve => {
        finish = resolve;
      });
      let checking!: () => void;
      const checked = new Promise<void>(resolve => {
        checking = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      try {
        const oldOptions = owner.prepareRunOptions(
          { runId: 'old-clear-run', memory: { resource: scope.resourceId, thread: scope.threadId } },
          pubsub,
        );
        await owner.registerRun(
          agent,
          {
            runId: 'old-clear-run',
            status: 'running',
            fullStream: (async function* () {})(),
            _waitUntilFinished: () => finished,
          } as any,
          oldOptions,
          pubsub,
        );
        await vi.waitFor(() => expect(remote.activeRunId()).toBe('old-clear-run'));
        // A lease read can have observed the old owner before its response arrives.
        vi.spyOn(pubsub, 'getLeaseOwner').mockImplementationOnce(async () => {
          checking();
          await gate;
          return 'old-clear-run';
        });
        expect(remote.abort({ clearPendingSignals: true })).toBe(true);
        await checked;
        pubsub.owners.set(key, 'new-clear-run');
        const newOptions = owner.prepareRunOptions(
          { runId: 'new-clear-run', memory: { resource: scope.resourceId, thread: scope.threadId } },
          pubsub,
        );
        const registration = owner.registerRun(
          agent,
          {
            runId: 'new-clear-run',
            status: 'running',
            fullStream: (async function* () {})(),
            _waitUntilFinished: () => finished,
          } as any,
          newOptions,
          pubsub,
        );
        await vi.waitFor(() => expect(owner.getActiveThreadRunId(scope, pubsub)).toBe('new-clear-run'));
        const survivor = owner.queueMessage(agent, 'successor pending input', scope, pubsub);
        await survivor.accepted;
        release();
        await registration;
        // This marker is handled after the stale request on the owner's serialized event tail.
        const marker = createSignal({ id: 'stale-clear-marker', type: 'user-message', contents: 'marker' });
        await pubsub.publish(`agent.thread-stream.${encodeURIComponent(key)}`, {
          type: 'agent.thread-stream',
          data: {
            type: 'signal-enqueued',
            runId: 'new-clear-run',
            signal: marker.toDataPart().data,
            sourceId: 'marker-source',
          },
        });
        await pubsub.flush();
        await nextTick();
        expect(await owner.cancelQueuedMessages(agent, { ...scope, signalIds: [marker.id] }, pubsub)).toEqual({
          cancelledSignalIds: [marker.id],
        });
        expect(owner.isRunAborted('new-clear-run', pubsub)).toBe(false);
        expect(owner.isRunAborted('old-clear-run', pubsub)).toBe(false);
        expect(await owner.cancelQueuedMessages(agent, { ...scope, signalIds: [survivor.signal.id] }, pubsub)).toEqual({
          cancelledSignalIds: [survivor.signal.id],
        });
        expect(pubsub.owners.get(key)).toBe('new-clear-run');
      } finally {
        release();
        finish();
        local.unsubscribe();
        remote.unsubscribe();
      }
    });
    it.each(['success', 'failure'] as const)(
      'notifies reentrant listeners after abort before preparation %s',
      async outcome => {
        const scope = { resourceId: 'reentrant-clear-user', threadId: 'reentrant-clear-thread' };
        const pubsub = new ControlledLeasePubSub();
        const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'next');
        let preparing!: () => void;
        const prepared = new Promise<void>(resolve => {
          preparing = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
          release = resolve;
        });
        let preparations = 0;
        const agent = new Agent({
          id: 'reentrant-clear',
          name: 'Reentrant clear',
          model,
          memory: new MockMemory(),
          pubsub,
          instructions: async () => {
            if (++preparations === 2) {
              preparing();
              await gate;
              if (outcome === 'failure') throw new Error('Preparation failed');
            }
            return 'Test';
          },
        });
        const subscription = await agent.subscribeToThread(scope);
        let armed = false;
        let abortedBeforeNotification: boolean | undefined;
        let startupRunId: string | undefined;
        let survivor: ReturnType<typeof agent.queueMessage> | undefined;
        const unsubscribe = agent.subscribeThreadEvents(scope, event => {
          if (!armed || event.count !== 0) return;
          armed = false;
          abortedBeforeNotification = !!startupRunId && agentThreadStreamRuntime.isRunAborted(startupRunId, pubsub);
          subscription.abort({ clearPendingSignals: true });
          survivor = agent.queueMessage('listener survivor', scope);
          throw new Error('Listener errors must not interrupt abort cleanup');
        });
        try {
          const first = await agent.stream('initial', {
            memory: { resource: scope.resourceId, thread: scope.threadId },
          });
          await vi.waitFor(() => expect(getStreamCount()).toBe(1));
          await agent.sendSignal({ type: 'user-message', contents: 'aborted startup' }, scope).accepted;
          subscription.abort();
          releaseFirst();
          await first.text;
          await prepared;
          startupRunId = agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub);
          await agent.queueMessage('cleared idle', scope).accepted;
          armed = true;
          expect(subscription.abort({ clearPendingSignals: true })).toBe(true);
          expect(abortedBeforeNotification).toBe(true);
          expect(survivor).toBeDefined();
          await survivor?.accepted;
          release();
          await vi.waitFor(() => expect(getStreamCount()).toBe(2));
          await vi.waitFor(() =>
            expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined(),
          );
          const prompts = JSON.stringify(model.doStreamCalls.slice(1));
          expect(prompts).toContain('listener survivor');
          // Successful preparation can persist aborted input as history; it must not execute it again.
          if (outcome === 'failure') expect(prompts).not.toContain('aborted startup');
          expect(JSON.stringify(model.doStreamCalls[1]?.prompt.at(-1))).toContain('listener survivor');
          expect(JSON.stringify(model.doStreamCalls[1]?.prompt.at(-1))).not.toContain('aborted startup');
          expect(prompts).not.toContain('cleared idle');
          const next = await agent.stream('after clear', {
            memory: { resource: scope.resourceId, thread: scope.threadId },
          });
          await next.text;
          expect(getStreamCount()).toBe(3);
        } finally {
          armed = false;
          release();
          releaseFirst();
          unsubscribe();
          subscription.unsubscribe();
        }
      },
    );
    it.each(
      (['pending', 'idle'] as const).flatMap(queue =>
        [false, true].flatMap(clearPendingSignals =>
          [false, true].map(cancelById => ({ queue, clearPendingSignals, cancelById })),
        ),
      ),
    )(
      'handles failed $queue preparation after abort with clearPendingSignals=$clearPendingSignals and cancelById=$cancelById',
      async ({ queue, clearPendingSignals, cancelById }) => {
        const scope = { resourceId: 'failed-clear-user', threadId: 'failed-clear-thread' };
        const pubsub = new ControlledLeasePubSub();
        const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'next');
        let preparing!: () => void;
        const prepared = new Promise<void>(resolve => {
          preparing = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
          release = resolve;
        });
        let preparations = 0;
        const agent = new Agent({
          id: 'failed-clear',
          name: 'Failed clear',
          model,
          memory: new MockMemory(),
          pubsub,
          instructions: async () => {
            if (++preparations === 2) {
              preparing();
              await gate;
              throw new Error('Queued preparation failed');
            }
            return 'Test';
          },
        });
        const subscription = await agent.subscribeToThread(scope);
        try {
          const first = await agent.stream('initial', {
            memory: { resource: scope.resourceId, thread: scope.threadId },
          });
          await vi.waitFor(() => expect(getStreamCount()).toBe(1));
          const queued =
            queue === 'pending'
              ? agent.sendSignal({ type: 'user-message', contents: 'failed queued input' }, scope)
              : agent.queueMessage('failed queued input', scope);
          await queued.accepted;
          subscription.abort();
          releaseFirst();
          await first.text;
          await prepared;
          if (cancelById) {
            // Handoff prevents local success; deliver the request before testing preparation cleanup.
            expect(await agent.cancelQueuedMessages({ ...scope, signalIds: [queued.signal.id] })).toEqual({
              cancelledSignalIds: [],
            });
            await pubsub.flush();
            await nextTick();
          }
          expect(subscription.abort({ clearPendingSignals })).toBe(true);
          release();
          await vi.waitFor(() => expect(pubsub.publishedData.some(data => data.type === 'run-failed')).toBe(true));
          await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
          const next = await agent.stream('new input', {
            memory: { resource: scope.resourceId, thread: scope.threadId },
          });
          await next.text;
          await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
          const prompts = JSON.stringify(model.doStreamCalls.slice(1));
          if (queue === 'pending' && !clearPendingSignals) expect(prompts).toContain('failed queued input');
          else expect(prompts).not.toContain('failed queued input');
          await vi.waitFor(() =>
            expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined(),
          );
        } finally {
          release();
          releaseFirst();
          subscription.unsubscribe();
        }
      },
    );
    it.each(['local', 'remote'] as const)(
      'clears pending and cross-agent idle work on %s abort only when requested',
      async origin => {
        for (const clearPendingSignals of [false, true]) {
          const scope = { resourceId: 'clear-user', threadId: `clear-${origin}-${clearPendingSignals}` };
          const pubsub = new ControlledLeasePubSub();
          const memory = new MockMemory();
          const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'next');
          const agent = new Agent({ id: 'clear-owner', name: 'Owner', instructions: 'Test', model, memory, pubsub });
          const other = new Agent({ id: 'clear-other', name: 'Other', instructions: 'Test', model, memory, pubsub });
          const subscription = origin === 'local' ? await agent.subscribeToThread(scope) : undefined;
          const remote = new AgentThreadStreamRuntime();
          const follower = await remote.subscribeToThread(agent, scope, pubsub);
          try {
            const output = await agent.stream('initial', {
              memory: { resource: scope.resourceId, thread: scope.threadId },
            });
            await vi.waitFor(() => expect(getStreamCount()).toBe(1));
            const pending = agent.sendSignal({ type: 'user-message', contents: 'pending to clear' }, scope);
            await pending.accepted;
            const idle = other.queueMessage('other agent idle', scope);
            await idle.accepted;
            await vi.waitFor(() => expect(follower.activeRunId()).toBe(output.runId));
            expect(
              origin === 'local'
                ? agent.abortThreadStream({ ...scope, clearPendingSignals })
                : follower.abort({ clearPendingSignals }),
            ).toBe(true);
            await vi.waitFor(() =>
              expect(
                pubsub.publishedData.some(data => data.type === 'run-aborted' && data.runId === output.runId),
              ).toBe(true),
            );
            releaseFirst();
            await output.text;
            await vi.waitFor(() =>
              expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined(),
            );
            await vi.waitFor(() => expect(getStreamCount()).toBe(clearPendingSignals ? 1 : 3));
            await vi.waitFor(() =>
              expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined(),
            );
            const { messages } = await memory.recall(scope);
            const texts = JSON.stringify(messages);
            if (clearPendingSignals) {
              expect(texts).not.toContain('pending to clear');
              expect(texts).not.toContain('other agent idle');
            } else {
              expect(texts).toContain('pending to clear');
              expect(texts).toContain('other agent idle');
            }
            await vi.waitFor(() =>
              expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined(),
            );
          } finally {
            releaseFirst();
            subscription?.unsubscribe();
            follower.unsubscribe();
          }
        }
      },
    );

    it('cancels selected pre-run and idle signals across Agents without changing owner-group cancellation', async () => {
      const scope = { resourceId: 'selected-user', threadId: 'selected-thread' };
      const pubsub = new ControlledLeasePubSub();
      const memory = new MockMemory();
      const model = createTextStreamModel('answer');
      let preparing!: () => void;
      const prepared = new Promise<void>(resolve => {
        preparing = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const agent = new Agent({
        id: 'selected-owner',
        name: 'Owner',
        model,
        memory,
        pubsub,
        instructions: async () => {
          preparing();
          await gate;
          return 'Test';
        },
      });
      const other = new Agent({ id: 'selected-other', name: 'Other', model, memory, pubsub, instructions: 'Test' });
      const counts: number[] = [];
      const unsubscribe = agent.subscribeThreadEvents(scope, event => counts.push(event.count));
      const subscription = await agent.subscribeToThread(scope);
      const started = agent.stream('initial', { memory: { resource: scope.resourceId, thread: scope.threadId } });
      try {
        await prepared;
        const preRun = agent.sendSignal({ type: 'user-message', contents: 'remove pre-run' }, scope);
        await preRun.accepted;
        const idle = other.queueMessage('remove other idle', { ...scope, queueOwnerId: 'group' });
        await idle.accepted;
        await other.queueMessage('keep other idle', { ...scope, queueOwnerId: 'keep' }).accepted;
        expect(await agent.cancelQueuedMessages({ ...scope, queueOwnerId: 'group' })).toEqual({
          cancelledSignalIds: [],
        });
        expect(
          await agent.cancelQueuedMessages({
            ...scope,
            threadId: 'wrong-thread',
            signalIds: [preRun.signal.id, idle.signal.id],
          }),
        ).toEqual({ cancelledSignalIds: [] });
        expect(
          await agent.cancelQueuedMessages({ ...scope, resourceId: 'wrong-user', signalIds: [preRun.signal.id] }),
        ).toEqual({ cancelledSignalIds: [] });
        expect(
          await other.cancelQueuedMessages({
            ...scope,
            signalIds: [preRun.signal.id, idle.signal.id, preRun.signal.id, 'missing'],
          }),
        ).toEqual({ cancelledSignalIds: [preRun.signal.id, idle.signal.id] });
        expect(await other.cancelQueuedMessages({ ...scope, signalIds: [preRun.signal.id] })).toEqual({
          cancelledSignalIds: [],
        });
        expect(counts.at(-1)).toBe(1);
        release();
        const output = await started;
        await output.text;
        await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(2));
        await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
        const { messages } = await memory.recall(scope);
        expect(JSON.stringify(messages)).not.toContain('remove pre-run');
        expect(JSON.stringify(messages)).not.toContain('remove other idle');
        expect(JSON.stringify(messages)).toContain('keep other idle');
        expect(model.doStreamCalls).toHaveLength(2);
        expect(counts.at(-1)).toBe(0);
      } finally {
        release();
        subscription.unsubscribe();
        unsubscribe();
      }
    });

    it('does not report a signal as cancelled after forwarding to another owner starts', async () => {
      const scope = { resourceId: 'forward-user', threadId: 'forward-thread' };
      const key = `${scope.resourceId}\u0000${scope.threadId}`;
      const pubsub = new ControlledLeasePubSub();
      const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'next');
      const agent = new Agent({
        id: 'forward-agent',
        name: 'Forward',
        instructions: 'Test',
        model,
        memory: new MockMemory(),
        pubsub,
      });
      const subscription = await agent.subscribeToThread(scope);
      let forwarding!: () => void;
      const forwarded = new Promise<void>(resolve => {
        forwarding = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const publish = pubsub.publish.bind(pubsub);
      vi.spyOn(pubsub, 'publish').mockImplementation(async (topic, event) => {
        if (event.data?.type === 'signal-enqueued' && event.data.runId === 'new-owner') {
          forwarding();
          await gate;
        }
        await publish(topic, event);
      });
      try {
        const output = await agent.stream('initial', {
          memory: { resource: scope.resourceId, thread: scope.threadId },
        });
        await vi.waitFor(() => expect(getStreamCount()).toBe(1));
        const queued = agent.sendSignal({ type: 'user-message', contents: 'forwarded input' }, scope);
        await queued.accepted;
        pubsub.onTransferLease = () => {
          pubsub.owners.set(key, 'new-owner');
        };
        expect(subscription.abort()).toBe(true);
        releaseFirst();
        await output.text;
        await forwarded;
        expect(await agent.cancelQueuedMessages({ ...scope, signalIds: [queued.signal.id] })).toEqual({
          cancelledSignalIds: [],
        });
        release();
        await vi.waitFor(() =>
          expect(pubsub.publishedData.some(data => data.type === 'signal-enqueued' && data.runId === 'new-owner')).toBe(
            true,
          ),
        );
        expect(getStreamCount()).toBe(1);
      } finally {
        release();
        releaseFirst();
        subscription.unsubscribe();
      }
    });

    it.each(
      (['pending', 'idle'] as const).flatMap(queue =>
        (['success', 'lost', 'transfer-rejection'] as const).flatMap(outcome =>
          (['local', 'remote'] as const).map(source => [queue, outcome, source] as const),
        ),
      ),
    )(
      'does not restore or forward a cancelled %s signal after lease %s via %s cancellation',
      async (queue, outcome, source) => {
        const scope = { resourceId: 'cancel-transfer-user', threadId: `cancel-transfer-${queue}-${outcome}-${source}` };
        const key = `${scope.resourceId}\u0000${scope.threadId}`;
        const pubsub = new ControlledLeasePubSub();
        const memory = new MockMemory();
        const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'after');
        const agent = new Agent({
          id: 'cancel-transfer',
          name: 'Transfer',
          instructions: 'Test',
          model,
          memory,
          pubsub,
        });
        const subscription = source === 'local' ? await agent.subscribeToThread(scope) : undefined;
        let transferStarted!: () => void;
        const transferring = new Promise<void>(resolve => {
          transferStarted = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
          release = resolve;
        });
        try {
          const output = await agent.stream('initial', {
            memory: { resource: scope.resourceId, thread: scope.threadId },
          });
          await vi.waitFor(() => expect(getStreamCount()).toBe(1));
          const queued =
            queue === 'pending'
              ? agent.sendSignal({ type: 'user-message', contents: 'cancel during lease' }, scope)
              : agent.queueMessage('cancel during lease', scope);
          await queued.accepted;
          pubsub.transferLeaseWait = gate;
          pubsub.onTransferLease = transferStarted;
          const acquireLease = vi.spyOn(pubsub, 'acquireLease');
          // Provider rejection falls back to acquisition, rather than entering failed-start recovery.
          if (outcome === 'transfer-rejection')
            vi.spyOn(pubsub, 'transferLease').mockImplementationOnce(async () => {
              transferStarted();
              await gate;
              throw new Error('Lease unavailable');
            });
          expect(agent.abortThreadStream(scope)).toBe(true);
          releaseFirst();
          await output.text;
          await transferring;
          if (source === 'remote') {
            await pubsub.publish(`agent.thread-stream.${encodeURIComponent(key)}`, {
              type: 'signals-cancelled',
              data: { type: 'signals-cancelled', signalIds: [queued.signal.id] },
            });
            await pubsub.flush();
            await nextTick();
          } else {
            expect(
              await agent.cancelQueuedMessages({ ...scope, signalIds: [queued.signal.id, queued.signal.id] }),
            ).toEqual({
              cancelledSignalIds: [queued.signal.id],
            });
          }
          expect(await agent.cancelQueuedMessages({ ...scope, signalIds: [queued.signal.id] })).toEqual({
            cancelledSignalIds: [],
          });
          if (outcome === 'lost') pubsub.owners.set(key, 'new-owner');
          release();
          await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
          expect(getStreamCount()).toBe(1);
          expect(
            pubsub.publishedData.filter(
              data =>
                data.type === 'signal-enqueued' && data.signal.id === queued.signal.id && data.runId !== output.runId,
            ),
          ).toEqual([]);
          if (outcome === 'transfer-rejection') {
            expect(acquireLease).toHaveBeenCalled();
            expect(pubsub.publishedData.some(data => data.type === 'run-failed')).toBe(false);
          }
          if (outcome === 'lost') {
            expect(pubsub.owners.get(key)).toBe('new-owner');
            await pubsub.releaseLease(key, 'new-owner');
          } else await vi.waitFor(() => expect(pubsub.owners.get(key)).toBeUndefined());
          const after = await agent.stream('after cancellation', {
            memory: { resource: scope.resourceId, thread: scope.threadId },
          });
          await after.text;
          expect(model.doStreamCalls).toHaveLength(2);
          expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).not.toContain('cancel during lease');
          if (source === 'remote')
            await vi.waitFor(() =>
              expect(pubsub.subscriberCount(`agent.thread-stream.${encodeURIComponent(key)}`)).toBe(0),
            );
        } finally {
          release();
          releaseFirst();
          subscription?.unsubscribe();
        }
      },
    );
  });

  it.each(['pre-run', 'pending'] as const)(
    'admits a forwarded signal once when first queued as %s',
    async firstQueue => {
      const pubsub = new ControlledLeasePubSub();
      const scope = { resourceId: 'forwarded-pre-run-user', threadId: 'forwarded-pre-run-thread' };
      const memory = new MockMemory();
      const model = createTextStreamModel('winner answer');
      const agent = new Agent({
        id: 'forwarded-pre-run',
        name: 'Forwarded pre-run',
        instructions: 'Test',
        model,
        memory,
        pubsub,
      });
      const subscription = await agent.subscribeToThread(scope);
      const signal = createSignal({
        id: 'same-forwarded-signal',
        type: 'user-message',
        contents: 'Only handle A once',
      });
      try {
        await agentThreadStreamRuntime.waitForCrossAgentThreadRun(
          agent,
          { runId: 'winner-run', memory: { resource: scope.resourceId, thread: scope.threadId } },
          pubsub,
        );
        for (const preRun of [firstQueue === 'pre-run', firstQueue !== 'pre-run']) {
          const runId = 'winner-run';
          await pubsub.publish(
            `agent.thread-stream.${encodeURIComponent(`${scope.resourceId}\u0000${scope.threadId}`)}`,
            {
              type: 'signal-enqueued',
              runId,
              data: { type: 'signal-enqueued', runId, signal: signal.toDataPart().data, preRun, sourceId: 'old-owner' },
            },
          );
        }
        await pubsub.flush();
        const output = await agent.stream('winner input', {
          runId: 'winner-run',
          memory: { resource: scope.resourceId, thread: scope.threadId },
        });
        await output.text;
        await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
        expect(model.doStreamCalls).toHaveLength(firstQueue === 'pre-run' ? 1 : 2);
        const prompt = model.doStreamCalls.at(-1)?.prompt;
        expect(JSON.stringify(prompt).match(/Only handle A once/g)).toHaveLength(1);
        const { messages } = await memory.recall(scope);
        expect(
          messages.filter(message =>
            message.content.parts.some(part => part.type === 'text' && part.text === 'Only handle A once'),
          ),
        ).toHaveLength(1);
      } finally {
        subscription.unsubscribe();
      }
    },
  );

  it.each(['thread', 'upstream', 'none'] as const)(
    'preserves pending order after %s cancellation and idle preparation failure',
    async cancellation => {
      const scope = { resourceId: 'idle-failure-user', threadId: `idle-failure-${cancellation}` };
      const pubsub = new ControlledLeasePubSub();
      const memory = new MockMemory();
      const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first response', 'answer');
      let preparing!: () => void;
      const prepared = new Promise<void>(resolve => {
        preparing = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const abort = new AbortController();
      let calls = 0;
      const agent = new Agent({
        id: 'idle-failure',
        name: 'Idle failure',
        model,
        memory,
        pubsub,
        instructions: async () => {
          if (++calls === 2) {
            preparing();
            await gate;
            throw new Error('Idle preparation failed');
          }
          return 'Test';
        },
      });
      const subscription = await agent.subscribeToThread(scope);
      try {
        const initial = await agent.stream('initial', {
          memory: { resource: scope.resourceId, thread: scope.threadId },
        });
        await vi.waitFor(() => expect(getStreamCount()).toBe(1));
        await agent.queueMessage('failed startup', {
          ...scope,
          ifIdle: { streamOptions: { abortSignal: abort.signal } },
        }).accepted;
        releaseFirst();
        await initial.text;
        await prepared;
        await agent.sendSignal({ type: 'user-message', contents: 'pre-run A' }, scope).accepted;
        await agent.queueMessage('idle C', scope).accepted;
        if (cancellation === 'thread') expect(subscription.abort()).toBe(true);
        if (cancellation === 'upstream') abort.abort();
        release();
        await vi.waitFor(() => expect(pubsub.publishedData.some(data => data.type === 'run-failed')).toBe(true));
        await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
        const { messages } = await memory.recall(scope);
        const order = messages.flatMap(message =>
          message.content.parts.flatMap(part =>
            part.type === 'text' && ['pre-run A', 'idle C'].includes(part.text) ? [part.text] : [],
          ),
        );
        expect(order).toEqual(['pre-run A', 'idle C']);
        expect(model.doStreamCalls).toHaveLength(3);
        expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('pre-run A');
        expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).not.toContain('idle C');
        expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain('idle C');
        expect(calls).toBe(4);
        await vi.waitFor(() => expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined());
      } finally {
        releaseFirst();
        release();
        subscription.unsubscribe();
      }
    },
  );

  it.each(['success', 'failure'] as const)(
    'delivers pre-run and idle signals after aborting before preparation %s',
    async outcome => {
      const scope = { resourceId: 'preparation-abort-user', threadId: 'preparation-abort-thread' };
      const pubsub = new ControlledLeasePubSub();
      const memory = new MockMemory();
      let reachedPreparation!: () => void;
      const preparing = new Promise<void>(resolve => {
        reachedPreparation = resolve;
      });
      let releasePreparation!: () => void;
      const preparationGate = new Promise<void>(resolve => {
        releasePreparation = resolve;
      });
      const model = createTextStreamModel('queued answer');
      let firstPreparation = true;
      const agent = new Agent({
        id: 'preparation-abort',
        name: 'Preparation abort',
        model,
        memory,
        pubsub,
        instructions: async () => {
          if (!firstPreparation) return 'Test';
          firstPreparation = false;
          reachedPreparation();
          await preparationGate;
          if (outcome === 'failure') throw new Error('Preparation failed after abort');
          return 'Test';
        },
      });
      const subscription = await agent.subscribeToThread(scope);
      const runId = 'aborted-preparation';
      const streamPromise = agent.stream('first', {
        runId,
        memory: { resource: scope.resourceId, thread: scope.threadId },
      });
      void streamPromise.catch(() => {});
      try {
        await preparing;
        expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBe(runId);
        expect(agentThreadStreamRuntime.hasThreadRun(runId, pubsub)).toBe(false);
        await agent.sendSignal({ type: 'user-message', contents: 'pre-run A' }, scope).accepted;
        await agent.queueMessage('idle B', scope).accepted;
        expect(subscription.abort()).toBe(true);
        expect(agentThreadStreamRuntime.drainPendingSignals(runId, pubsub, 'pre-run')).toEqual([]);
        releasePreparation();
        if (outcome === 'failure') {
          await expect(streamPromise).rejects.toThrow('Preparation failed after abort');
        } else {
          const stream = await streamPromise;
          await stream.text;
        }
        await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
        await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(2));
        const { messages } = await memory.recall(scope);
        const order = messages.flatMap(message =>
          message.content.parts.flatMap(part =>
            part.type === 'text' && ['pre-run A', 'idle B'].includes(part.text) ? [part.text] : [],
          ),
        );
        expect(order).toEqual(['pre-run A', 'idle B']);
        expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain('pre-run A');
        expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).not.toContain('idle B');
        expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('idle B');
        await vi.waitFor(() => expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined());
      } finally {
        releasePreparation();
        subscription.unsubscribe();
      }
    },
  );

  it.each(
    (['none', 'thread', 'upstream', 'remote'] as const).flatMap(cancellation =>
      (['owner', 'follower'] as const).map(queueLocation => [cancellation, queueLocation] as const),
    ),
  )(
    'preserves pending-before-idle order after %s cancellation with idle work on the %s',
    async (cancellation, queueLocation) => {
      const scope = { resourceId: 'mixed-queue-user', threadId: `mixed-${cancellation}` };
      const pubsub = new ControlledLeasePubSub();
      const memory = new MockMemory();
      const upstream = new AbortController();
      const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel(
        'first response',
        'later response',
      );
      const agent = new Agent({ id: 'mixed-queue', name: 'Mixed queue', instructions: 'Test', model, memory, pubsub });
      const subscription = await agent.subscribeToThread(scope);
      // A separate runtime has no owner records and must forward abort over PubSub.
      const follower = new AgentThreadStreamRuntime();
      const remoteSubscription = await follower.subscribeToThread(agent, scope, pubsub);
      const stream = await agent.stream('first', {
        memory: { resource: scope.resourceId, thread: scope.threadId },
        abortSignal: upstream.signal,
      });
      try {
        await vi.waitFor(() => expect(getStreamCount()).toBe(1));
        await agent.sendSignal({ type: 'user-message', contents: 'pending A' }, scope).accepted;
        await vi.waitFor(() => expect(remoteSubscription.activeRunId()).toBe(stream.runId));
        await (
          queueLocation === 'owner'
            ? agent.queueMessage('idle B', scope)
            : follower.queueMessage(agent, 'idle B', scope, pubsub)
        ).accepted;
        if (cancellation === 'thread') expect(subscription.abort()).toBe(true);
        if (cancellation === 'upstream') upstream.abort();
        if (cancellation === 'remote') {
          await vi.waitFor(() => expect(remoteSubscription.activeRunId()).toBe(stream.runId));
          expect(remoteSubscription.abort()).toBe(true);
          await vi.waitFor(() =>
            expect(pubsub.publishedData.some(data => data.type === 'run-aborted' && data.runId === stream.runId)).toBe(
              true,
            ),
          );
          expect(
            pubsub.publishedData.some(data => data.type === 'run-abort-requested' && data.runId === stream.runId),
          ).toBe(true);
        }
        releaseFirst();
        await stream.text;
        await vi.waitFor(() => expect(getStreamCount()).toBe(3));
        await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
        const { messages } = await memory.recall(scope);
        const order = messages.flatMap(message =>
          message.content.parts.flatMap(part =>
            part.type === 'text' && ['pending A', 'idle B'].includes(part.text) ? [part.text] : [],
          ),
        );
        expect(order).toEqual(['pending A', 'idle B']);
        expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('pending A');
        expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).not.toContain('idle B');
        expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain('idle B');
        await vi.waitFor(() => expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined());
      } finally {
        releaseFirst();
        subscription.unsubscribe();
        remoteSubscription.unsubscribe();
      }
    },
  );

  describe('follower idle message forwarded to a run that has already ended', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    const isIdleBForward = (data: any) =>
      data?.type === 'signal-enqueued' && JSON.stringify(data.signal).includes('idle B');

    it('drains the message again when the run it was forwarded to ends without admitting it', async () => {
      const scope = { resourceId: 'ended-owner-user', threadId: 'ended-owner-after-forward' };
      let forwarded!: () => void;
      const forwardSent = new Promise<void>(resolve => {
        forwarded = resolve;
      });
      let followUpCompleted!: () => void;
      const completed = new Promise<void>(resolve => {
        followUpCompleted = resolve;
      });
      let firstRunId: string | undefined;
      // The follow-up run stays live until the follower forwards to it, and the forward is delivered only
      // after that run has finished, which is when the owner no longer admits it.
      class LateForwardPubSub extends ControlledLeasePubSub {
        override async publish(topic: string, event: any): Promise<void> {
          if (isIdleBForward(event.data)) {
            forwarded();
            await completed;
          }
          await super.publish(topic, event);
          if (event.data?.type === 'run-completed' && firstRunId && event.data.runId !== firstRunId) {
            followUpCompleted();
          }
        }
      }
      const pubsub = new LateForwardPubSub();
      const memory = new MockMemory();
      const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel(
        'first response',
        'later response',
      );
      const doStream = model.doStream.bind(model);
      model.doStream = async options => {
        if (getStreamCount() === 1) await forwardSent;
        return doStream(options);
      };
      const agent = new Agent({ id: 'ended-owner', name: 'Ended owner', instructions: 'Test', model, memory, pubsub });
      const subscription = await agent.subscribeToThread(scope);
      const follower = new AgentThreadStreamRuntime();
      const remoteSubscription = await follower.subscribeToThread(agent, scope, pubsub);
      const stream = await agent.stream('first', { memory: { resource: scope.resourceId, thread: scope.threadId } });
      firstRunId = stream.runId;
      try {
        await vi.waitFor(() => expect(getStreamCount()).toBe(1));
        await agent.sendSignal({ type: 'user-message', contents: 'pending A' }, scope).accepted;
        await vi.waitFor(() => expect(remoteSubscription.activeRunId()).toBe(stream.runId));
        await follower.queueMessage(agent, 'idle B', scope, pubsub).accepted;
        // Cancelling the first run hands "pending A" to a follow-up run that holds the lease when the
        // follower forwards "idle B".
        expect(subscription.abort()).toBe(true);
        releaseFirst();
        await stream.text;
        await vi.waitFor(() => expect(getStreamCount()).toBe(3));
        expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('pending A');
        expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).not.toContain('idle B');
        expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain('idle B');
      } finally {
        forwarded();
        followUpCompleted();
        releaseFirst();
        subscription.unsubscribe();
        remoteSubscription.unsubscribe();
      }
    });

    /**
     * The first run is cancelled with "pending A" waiting, so a follow-up run takes the lease. The follower then
     * forwards "idle B" to that follow-up run, and the forward is delivered only once `deliverForward` resolves.
     */
    async function forwardToFollowUpRun(
      name: string,
      {
        queueOwnerId,
        silentRunEnds = false,
        counts,
      }: { queueOwnerId?: string; silentRunEnds?: boolean; counts?: number[] } = {},
    ) {
      const scope = { resourceId: `${name}-user`, threadId: `${name}-thread` };
      let forwarded!: () => void;
      const forwardSent = new Promise<void>(resolve => {
        forwarded = resolve;
      });
      let deliver!: () => void;
      const deliverForward = new Promise<void>(resolve => {
        deliver = resolve;
      });
      class HeldForwardPubSub extends ControlledLeasePubSub {
        override async publish(topic: string, event: any): Promise<void> {
          if (isIdleBForward(event.data)) {
            forwardedTo.push(event.data.runId);
            forwarding = true;
            forwarded();
            await deliverForward;
          }
          // An owner that dies says nothing more about its run.
          if (
            silentRunEnds &&
            forwarding &&
            ['run-completed', 'run-failed', 'run-aborted'].includes(event.data?.type)
          ) {
            return;
          }
          await super.publish(topic, event);
        }
      }
      let forwarding = false;
      const forwardedTo: string[] = [];
      const pubsub = new HeldForwardPubSub();
      const memory = new MockMemory();
      const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel(
        'first response',
        'later response',
      );
      let releaseFollowUp!: () => void;
      const followUpGate = new Promise<void>(resolve => {
        releaseFollowUp = resolve;
      });
      const doStream = model.doStream.bind(model);
      model.doStream = async options => {
        // Keep the follow-up run live until the follower has forwarded to it.
        if (getStreamCount() === 1) await Promise.all([forwardSent, followUpGate]);
        return doStream(options);
      };
      const agent = new Agent({ id: name, name, instructions: 'Test', model, memory, pubsub });
      const subscription = await agent.subscribeToThread(scope);
      const follower = new AgentThreadStreamRuntime();
      const remoteSubscription = await follower.subscribeToThread(agent, scope, pubsub);
      const stopListening = counts
        ? follower.subscribeThreadEvents(
            agent,
            { ...scope, queueOwnerId },
            event => {
              if (event.type === 'queue-count-changed') counts.push(event.count);
            },
            pubsub,
          )
        : undefined;
      const stream = await agent.stream('first', { memory: { resource: scope.resourceId, thread: scope.threadId } });
      const cleanup = () => {
        stopListening?.();
        forwarded();
        deliver();
        releaseFollowUp();
        releaseFirst();
        subscription.unsubscribe();
        remoteSubscription.unsubscribe();
      };
      try {
        await vi.waitFor(() => expect(getStreamCount()).toBe(1));
        await agent.sendSignal({ type: 'user-message', contents: 'pending A' }, scope).accepted;
        await vi.waitFor(() => expect(remoteSubscription.activeRunId()).toBe(stream.runId));
        await follower.queueMessage(agent, 'idle B', { ...scope, queueOwnerId }, pubsub).accepted;
        expect(subscription.abort()).toBe(true);
        releaseFirst();
        await stream.text;
        await forwardSent;
      } catch (error) {
        cleanup();
        throw error;
      }
      return {
        scope,
        pubsub,
        agent,
        model,
        stream,
        subscription,
        follower,
        forwardedTo,
        getStreamCount,
        deliver,
        releaseFollowUp,
        cleanup,
      };
    }

    it('runs a message forwarded to a run that is then stopped exactly once', async () => {
      const { pubsub, model, subscription, getStreamCount, deliver, releaseFollowUp, cleanup } =
        await forwardToFollowUpRun('stopped-owner');
      try {
        expect(subscription.abort()).toBe(true);
        await vi.waitFor(() => expect(pubsub.publishedData.some(data => data.type === 'run-aborted')).toBe(true));
        deliver();
        releaseFollowUp();
        await vi.waitFor(() => expect(getStreamCount()).toBe(3));
        expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain('idle B');
        // It runs once: the stopped run admitted it while winding down, or it was queued again, never both.
        await vi.waitFor(() => expect(pubsub.owners.size).toBe(0));
        expect(getStreamCount()).toBe(3);
      } finally {
        cleanup();
      }
    });

    it('keeps a forward held when its run ends here only because another execution took it over', async () => {
      const { scope, pubsub, model, forwardedTo, getStreamCount, deliver, releaseFollowUp, cleanup } =
        await forwardToFollowUpRun('superseded-owner');
      try {
        const runId = forwardedTo[0]!;
        // The execution that lost the run says so; the run goes on under an execution this follower never registered.
        await pubsub.publish(agentThreadStreamTopicForKey(`${scope.resourceId}\u0000${scope.threadId}`), {
          type: 'agent.thread-stream',
          runId,
          data: { type: 'run-completed', runId, streamId: 'lost-execution-stream', superseded: true },
        });
        await nextTick();
        await nextTick();
        // Held, not queued again: requeueing would forward it a second time.
        expect(forwardedTo).toHaveLength(1);
        deliver();
        releaseFollowUp();
        await vi.waitFor(() => expect(getStreamCount()).toBe(3));
        await vi.waitFor(() => expect(pubsub.owners.size).toBe(0));
        await nextTick();
        expect(getStreamCount()).toBe(3);
        expect(forwardedTo).toHaveLength(1);
        expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain('idle B');
      } finally {
        cleanup();
      }
    });

    it('keeps a forward held when an older registration of its still-live run is discarded', async () => {
      const { scope, pubsub, model, forwardedTo, getStreamCount, deliver, releaseFollowUp, cleanup } =
        await forwardToFollowUpRun('stale-discard');
      try {
        const runId = forwardedTo[0]!;
        // A rolled-back older registration of the run; the run still holds the lease under its newer registration.
        await pubsub.publish(agentThreadStreamTopicForKey(`${scope.resourceId}\u0000${scope.threadId}`), {
          type: 'agent.thread-stream',
          runId,
          data: { type: 'run-discarded', runId, streamId: 'stale-registration-stream' },
        });
        await nextTick();
        await nextTick();
        // Held, not queued again: requeueing would forward it a second time.
        expect(forwardedTo).toHaveLength(1);
        deliver();
        releaseFollowUp();
        await vi.waitFor(() => expect(getStreamCount()).toBe(3));
        await vi.waitFor(() => expect(pubsub.owners.size).toBe(0));
        await nextTick();
        expect(getStreamCount()).toBe(3);
        expect(forwardedTo).toHaveLength(1);
        expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain('idle B');
      } finally {
        cleanup();
      }
    });

    it('does not run a forwarded message cancelled from its queue before the owner admitted it', async () => {
      const { scope, agent, model, follower, pubsub, getStreamCount, deliver, releaseFollowUp, cleanup } =
        await forwardToFollowUpRun('cancelled-forward', { queueOwnerId: 'group' });
      const counts: number[] = [];
      const stopListening = follower.subscribeThreadEvents(
        agent,
        { ...scope, queueOwnerId: 'group' },
        event => {
          if (event.type === 'queue-count-changed') counts.push(event.count);
        },
        pubsub,
      );
      try {
        expect(counts.at(-1)).toBe(1);
        const { cancelledSignalIds } = await follower.cancelQueuedMessages(
          agent,
          { ...scope, queueOwnerId: 'group' },
          pubsub,
        );
        expect(cancelledSignalIds).toHaveLength(1);
        expect(counts.at(-1)).toBe(0);
        releaseFollowUp();
        await vi.waitFor(() =>
          expect(pubsub.publishedData.filter(data => data.type === 'run-completed')).toHaveLength(2),
        );
        deliver();
        await vi.waitFor(() => expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined());
        await nextTick();
        expect(getStreamCount()).toBe(2);
        expect(JSON.stringify(model.doStreamCalls)).not.toContain('idle B');
      } finally {
        stopListening();
        cleanup();
      }
    });

    it('ignores a probe of a lease loss for a message re-forwarded since under the same id', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const pubsub = new ControlledLeasePubSub();
      const scope = { resourceId: 'reforwarded', threadId: 'reforwarded' };
      const key = `${scope.resourceId}\u0000${scope.threadId}`;
      const topic = agentThreadStreamTopicForKey(key);
      const model = createTextStreamModel('done');
      const agent = new Agent({
        id: 'reforwarded',
        name: 'Reforwarded',
        instructions: 'Test',
        model,
        memory: new MockMemory(),
        pubsub,
      });
      const heldProbes: Array<() => void> = [];
      let holdingProbes = false;
      const subscribe = pubsub.subscribe.bind(pubsub);
      pubsub.subscribe = async (subscribedTopic, cb) =>
        subscribe(subscribedTopic, event => {
          if (subscribedTopic === topic && event.data?.type === 'forwarded-lease-probe') {
            if (holdingProbes) heldProbes.push(() => void cb(event));
            return;
          }
          return cb(event);
        });
      const tick = async () => {
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        await pubsub.flush();
        await nextTick();
      };
      const forwardedTo = (runId: string) =>
        pubsub.publishedData.filter(data => data.type === 'signal-enqueued' && data.runId === runId);
      const forwardOnRunEnd = async (endingRunId: string, contents: string, ownerRunId: string) => {
        pubsub.owners.set(key, endingRunId);
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId: endingRunId,
          data: {
            type: 'run-registered',
            runId: endingRunId,
            streamId: `${endingRunId}-stream`,
            streamSeq: 1,
            agentId: agent.id,
          },
        });
        await vi.waitFor(() => expect(observer.activeRunId()).toBe(endingRunId));
        await follower.queueMessage(agent, contents, scope, pubsub).accepted;
        pubsub.owners.set(key, ownerRunId);
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId: endingRunId,
          data: { type: 'run-completed', runId: endingRunId, streamId: `${endingRunId}-stream` },
        });
        await vi.waitFor(() => expect(forwardedTo(ownerRunId)).toHaveLength(1));
        await pubsub.flush();
      };
      const follower = new AgentThreadStreamRuntime();
      const observer = await follower.subscribeToThread(agent, scope, pubsub);
      const prompts = () => model.doStreamCalls.map(call => JSON.stringify(call.prompt));
      try {
        await forwardOnRunEnd('first-remote-run', 'reforwarded message', 'run-a');
        await forwardOnRunEnd('second-remote-run', 'other message', 'run-c');
        // Runs A and C both die without admitting: one lease loss covers both forwards, and its probe stays in flight.
        pubsub.owners.delete(key);
        holdingProbes = true;
        for (let i = 0; i < 8 && heldProbes.length === 0; i++) await tick();
        expect(heldProbes.length).toBeGreaterThan(0);
        // Run A's end arrives late, so its message is queued again and re-forwarded to run B under the same id.
        pubsub.owners.set(key, 'run-b');
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId: 'run-a',
          data: { type: 'run-completed', runId: 'run-a', streamId: 'run-a-stream' },
        });
        await vi.waitFor(() => expect(forwardedTo('run-b')).toHaveLength(1));
        const signalId = forwardedTo('run-b')[0]!.signal.id;
        expect(forwardedTo('run-a')[0]!.signal.id).toBe(signalId);
        await pubsub.flush();
        // Run B lets go before this reader reads its admission: the reader misses the lease once, then reads the old
        // loss's probe.
        pubsub.owners.delete(key);
        await tick();
        for (const deliver of heldProbes.splice(0)) deliver();
        await vi.waitFor(() => expect(prompts().some(prompt => prompt.includes('other message'))).toBe(true));
        // Run C's message is queued again, but the old loss does not cover the re-forward to run B: it stays held, so
        // the forwarder keeps checking the lease and starts a lease loss of its own for it. That loss's probes stay
        // held until run B's admission is in, as a reader in publish order would read them after it.
        const probes = () => pubsub.publishedData.filter(data => data.type === 'forwarded-lease-probe').length;
        const probesBefore = probes();
        for (let i = 0; i < 4 && probes() === probesBefore; i++) await tick();
        expect(probes()).toBeGreaterThan(probesBefore);
        expect(heldProbes.length).toBeGreaterThan(0);
        expect(prompts().some(prompt => prompt.includes('reforwarded message'))).toBe(false);
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId: 'run-b',
          data: { type: 'user-message-admitted', signalId, admittedRunId: 'run-b' },
        });
        await pubsub.flush();
        holdingProbes = false;
        for (const deliver of heldProbes.splice(0)) deliver();
        await pubsub.flush();
        for (let i = 0; i < 12; i++) await tick();
        expect(prompts().filter(prompt => prompt.includes('other message'))).toHaveLength(1);
        expect(prompts().some(prompt => prompt.includes('reforwarded message'))).toBe(false);
      } finally {
        observer.unsubscribe();
        follower.resetForTests();
      }
    });

    it('drains the message again when the run it was forwarded to loses its lease without an event', async () => {
      // Checks of the lease run on the interval timer, which is the only one faked.
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const { scope, pubsub, model, stream, getStreamCount, deliver, releaseFollowUp, cleanup } =
        await forwardToFollowUpRun('vanished-owner', { silentRunEnds: true });
      try {
        // Let the follow-up run's registration reach every subscriber before the run ends. The owner here shares this
        // process, and a registration handled after the run ended would mark it active again, with the run-end event
        // this test swallows as the only thing that could clear it.
        await vi.waitFor(() =>
          expect(pubsub.publishedData.some(data => data.type === 'run-registered' && data.runId !== stream.runId)).toBe(
            true,
          ),
        );
        await pubsub.flush();
        await nextTick();
        releaseFollowUp();
        await vi.waitFor(() => expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined());
        deliver();
        await nextTick();
        expect(getStreamCount()).toBe(2);
        // The lease must be missing on two checks in a row.
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        expect(getStreamCount()).toBe(2);
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        await vi.waitFor(() => expect(getStreamCount()).toBe(3));
        expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain('idle B');
      } finally {
        cleanup();
      }
    });

    it('drains the message once the lease drops a remote run whose end this runtime stopped watching', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const pubsub = new ControlledLeasePubSub();
      const scope = { resourceId: 'vanished-remote', threadId: 'vanished-remote' };
      const key = `${scope.resourceId}\u0000${scope.threadId}`;
      const runId = 'vanished-remote-run';
      const model = createTextStreamModel('recovered');
      const agent = new Agent({
        id: 'vanished-remote',
        name: 'Vanished remote',
        instructions: 'Test',
        model,
        memory: new MockMemory(),
        pubsub,
      });
      const follower = new AgentThreadStreamRuntime();
      const observer = await follower.subscribeToThread(agent, scope, pubsub);
      try {
        pubsub.owners.set(key, 'old-remote-run');
        await pubsub.publish(agentThreadStreamTopicForKey(key), {
          type: 'agent.thread-stream',
          runId: 'old-remote-run',
          data: {
            type: 'run-registered',
            runId: 'old-remote-run',
            streamId: 'old-stream',
            streamSeq: 1,
            agentId: agent.id,
          },
        });
        await vi.waitFor(() => expect(observer.activeRunId()).toBe('old-remote-run'));
        await follower.queueMessage(agent, 'recover me', scope, pubsub).accepted;
        pubsub.owners.set(key, runId);
        await pubsub.publish(agentThreadStreamTopicForKey(key), {
          type: 'agent.thread-stream',
          runId: 'old-remote-run',
          data: { type: 'run-completed', runId: 'old-remote-run', streamId: 'old-stream' },
        });
        await vi.waitFor(() =>
          expect(pubsub.publishedData.some(data => data.type === 'signal-enqueued' && data.runId === runId)).toBe(true),
        );
        await pubsub.publish(agentThreadStreamTopicForKey(key), {
          type: 'agent.thread-stream',
          runId,
          data: { type: 'run-registered', runId, streamId: 'remote-stream', streamSeq: 1, agentId: agent.id },
        });
        await vi.waitFor(() => expect(observer.activeRunId()).toBe(runId));
        observer.unsubscribe();
        pubsub.owners.delete(key);
        for (let tick = 0; tick < 5; tick++) {
          await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
          await pubsub.flush();
          await nextTick();
        }
        await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
      } finally {
        observer.unsubscribe();
        follower.resetForTests();
      }
    });

    /**
     * A message forwarded to a remote run whose end this runtime stopped watching, then the lease drops that run. The
     * forwarder's lease probe is held back; `whileProbeHeld` runs once one is held, before it is read back. With
     * `keepWatching` this runtime keeps its thread observer, so it sees the run register but never end (its process
     * died).
     */
    async function recoverWithProbeHeld(
      name: string,
      whileProbeHeld: (ctx: {
        key: string;
        runId: string;
        topic: string;
        pubsub: ControlledLeasePubSub;
      }) => Promise<void>,
      {
        keepWatching = false,
        afterProbe,
      }: {
        keepWatching?: boolean;
        /** Runs once the held probes reached the follower, before it is reset. */
        afterProbe?: (ctx: {
          key: string;
          runId: string;
          pubsub: ControlledLeasePubSub;
          model: ReturnType<typeof createTextStreamModel>;
          tick: () => Promise<void>;
          probeHandlings: Array<Promise<unknown>>;
        }) => Promise<void>;
      } = {},
    ) {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const pubsub = new ControlledLeasePubSub();
      const scope = { resourceId: name, threadId: name };
      const key = `${scope.resourceId}\u0000${scope.threadId}`;
      const topic = agentThreadStreamTopicForKey(key);
      const runId = `${name}-run`;
      const model = createTextStreamModel('recovered');
      const agent = new Agent({ id: name, name, instructions: 'Test', model, memory: new MockMemory(), pubsub });
      const heldProbes: Array<() => void> = [];
      const probeHandlings: Array<Promise<unknown>> = [];
      const subscribe = pubsub.subscribe.bind(pubsub);
      pubsub.subscribe = async (subscribedTopic, cb) =>
        subscribe(subscribedTopic, event => {
          if (subscribedTopic === topic && event.data?.type === 'forwarded-lease-probe') {
            heldProbes.push(() => void probeHandlings.push(Promise.resolve(cb(event))));
            return;
          }
          return cb(event);
        });
      const tick = async () => {
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        await pubsub.flush();
        await nextTick();
      };
      const follower = new AgentThreadStreamRuntime();
      const observer = await follower.subscribeToThread(agent, scope, pubsub);
      try {
        pubsub.owners.set(key, 'old-remote-run');
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId: 'old-remote-run',
          data: {
            type: 'run-registered',
            runId: 'old-remote-run',
            streamId: 'old-stream',
            streamSeq: 1,
            agentId: agent.id,
          },
        });
        await vi.waitFor(() => expect(observer.activeRunId()).toBe('old-remote-run'));
        await follower.queueMessage(agent, 'recover me', scope, pubsub).accepted;
        pubsub.owners.set(key, runId);
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId: 'old-remote-run',
          data: { type: 'run-completed', runId: 'old-remote-run', streamId: 'old-stream' },
        });
        await vi.waitFor(() =>
          expect(pubsub.publishedData.some(data => data.type === 'signal-enqueued' && data.runId === runId)).toBe(true),
        );
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId,
          data: { type: 'run-registered', runId, streamId: 'remote-stream', streamSeq: 1, agentId: agent.id },
        });
        await vi.waitFor(() => expect(observer.activeRunId()).toBe(runId));
        if (!keepWatching) observer.unsubscribe();
        pubsub.owners.delete(key);
        for (let i = 0; i < 8 && heldProbes.length === 0; i++) await tick();
        expect(heldProbes.length).toBeGreaterThan(0);
        await whileProbeHeld({ key, runId, topic, pubsub });
        for (const deliver of heldProbes.splice(0)) deliver();
        await pubsub.flush();
        await nextTick();
        await afterProbe?.({ key, runId, pubsub, model, tick, probeHandlings });
        return { model, pubsub, key };
      } finally {
        observer.unsubscribe();
        follower.resetForTests();
      }
    }

    it('drains a recovered message when the lapsed remote run registered another stream during the probe', async () => {
      const { model } = await recoverWithProbeHeld(
        'restreamed-remote',
        async ({ key, runId, topic, pubsub }) => {
          // Before the probe comes back, the same run briefly takes the lease back and registers a new stream, which
          // takes the slot; then its process dies too and the lease drops it again.
          pubsub.owners.set(key, runId);
          await pubsub.publish(topic, {
            type: 'agent.thread-stream',
            runId,
            data: {
              type: 'run-registered',
              runId,
              streamId: 'remote-stream-2',
              streamSeq: 2,
              agentId: 'restreamed-remote',
            },
          });
          await pubsub.flush();
          await nextTick();
          pubsub.owners.delete(key);
        },
        { keepWatching: true },
      );
      await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
    });

    it('leaves the lease with a run that took it back before the probe came back', async () => {
      const { model, pubsub, key } = await recoverWithProbeHeld(
        'reacquired-remote',
        async ({ key, runId, pubsub }) => {
          pubsub.owners.set(key, runId);
        },
        {
          afterProbe: async ({ key, runId, pubsub, tick }) => {
            // The probe's read saw the run hold the lease, which ends that loss: when the run lets go again, one
            // missed check is not enough to probe.
            pubsub.owners.delete(key);
            const probes = pubsub.publishedData.filter(data => data.type === 'forwarded-lease-probe').length;
            await tick();
            expect(pubsub.publishedData.filter(data => data.type === 'forwarded-lease-probe')).toHaveLength(probes);
            pubsub.owners.set(key, runId);
          },
        },
      );
      await nextTick();
      expect(pubsub.owners.get(key)).toBe('reacquired-remote-run');
      expect(model.doStreamCalls).toHaveLength(0);
      // A wrongly queued copy would lose a fresh acquire to the run and be forwarded to it a second time.
      expect(
        pubsub.publishedData.filter(data => data.type === 'signal-enqueued' && data.runId === 'reacquired-remote-run'),
      ).toHaveLength(1);
    });

    it('keeps a forward held when its run took the lease back while the returned probe read the lease', async () => {
      let releaseRead!: () => void;
      const readHeld = new Promise<void>(resolve => {
        releaseRead = resolve;
      });
      let readStarted = false;
      const { model, pubsub } = await recoverWithProbeHeld(
        'regained-during-read',
        async ({ pubsub }) => {
          // The next lease read is the returned probe's: it samples the lease (still free) and then stalls.
          const readOwner = pubsub.getLeaseOwner.bind(pubsub);
          let holdNext = true;
          pubsub.getLeaseOwner = async (leaseKey: string) => {
            const owner = await readOwner(leaseKey);
            if (!holdNext) return owner;
            holdNext = false;
            readStarted = true;
            await readHeld;
            return owner;
          };
        },
        {
          afterProbe: async ({ key, runId, pubsub, model, tick }) => {
            expect(readStarted).toBe(true);
            // During that read the run takes the lease back (a check sees it), may admit the forward, then loses the
            // lease again for one check only. The stale sample must not queue the forward.
            pubsub.owners.set(key, runId);
            await tick();
            pubsub.owners.delete(key);
            await tick();
            releaseRead();
            await pubsub.flush();
            await nextTick();
            // A wrongly queued forward runs here on the free thread; give it the time it takes to start.
            await new Promise(resolve => setTimeout(resolve, 50));
            expect(model.doStreamCalls).toHaveLength(0);
            expect(
              pubsub.publishedData.filter(data => data.type === 'signal-enqueued' && data.runId === runId),
            ).toHaveLength(1);
          },
        },
      );
      expect(pubsub.publishedData.filter(data => data.type === 'signal-enqueued')).toHaveLength(1);
      expect(model.doStreamCalls).toHaveLength(0);
    });

    it('finishes handling a probe whose recovered forward goes to another run on a pubsub that awaits delivery', async () => {
      await recoverWithProbeHeld(
        'recovered-to-other-run',
        async ({ key, pubsub }) => {
          // Another run took the free thread, so the recovered message is forwarded to it, and publishing that forward
          // returns only once this runtime's own control reader has handled it.
          pubsub.owners.set(key, 'run-b');
          pubsub.awaitDelivery = true;
        },
        {
          afterProbe: async ({ pubsub, probeHandlings }) => {
            await vi.waitFor(() =>
              expect(pubsub.publishedData.some(data => data.type === 'signal-enqueued' && data.runId === 'run-b')).toBe(
                true,
              ),
            );
            const outcome = await Promise.race([
              Promise.all(probeHandlings).then(() => 'handled'),
              new Promise(resolve => setTimeout(() => resolve('stuck'), 200)),
            ]);
            pubsub.awaitDelivery = false;
            expect(outcome).toBe('handled');
          },
        },
      );
    });

    it('does not queue a forward again on the probe of a lease loss it has missed only one check of', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const pubsub = new ControlledLeasePubSub();
      const scope = { resourceId: 'one-miss', threadId: 'one-miss' };
      const key = `${scope.resourceId}\u0000${scope.threadId}`;
      const topic = agentThreadStreamTopicForKey(key);
      const model = createTextStreamModel('done');
      const agent = new Agent({
        id: 'one-miss',
        name: 'One miss',
        instructions: 'Test',
        model,
        memory: new MockMemory(),
        pubsub,
      });
      const tick = async () => {
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        await pubsub.flush();
        await nextTick();
      };
      const forwardOnRunEnd = async (endingRunId: string, contents: string, ownerRunId: string) => {
        pubsub.owners.set(key, endingRunId);
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId: endingRunId,
          data: {
            type: 'run-registered',
            runId: endingRunId,
            streamId: `${endingRunId}-stream`,
            streamSeq: 1,
            agentId: agent.id,
          },
        });
        await vi.waitFor(() => expect(observer.activeRunId()).toBe(endingRunId));
        await follower.queueMessage(agent, contents, scope, pubsub).accepted;
        pubsub.owners.set(key, ownerRunId);
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId: endingRunId,
          data: { type: 'run-completed', runId: endingRunId, streamId: `${endingRunId}-stream` },
        });
        await vi.waitFor(() =>
          expect(
            pubsub.publishedData.some(
              data =>
                data.type === 'signal-enqueued' &&
                data.runId === ownerRunId &&
                JSON.stringify(data.signal).includes(contents),
            ),
          ).toBe(true),
        );
        await pubsub.flush();
      };
      const prompts = () => model.doStreamCalls.map(call => JSON.stringify(call.prompt));
      let holdProbes = false;
      const heldProbes: Array<() => void> = [];
      const subscribe = pubsub.subscribe.bind(pubsub);
      pubsub.subscribe = async (subscribedTopic, cb) =>
        subscribe(subscribedTopic, event => {
          if (holdProbes && subscribedTopic === topic && event.data?.type === 'forwarded-lease-probe') {
            heldProbes.push(() => void cb(event));
            return;
          }
          return cb(event);
        });
      // The production topology: one runtime per process, so the run its drain starts is the one it tracks.
      const follower = agentThreadStreamRuntime;
      const observer = await follower.subscribeToThread(agent, scope, pubsub);
      try {
        await forwardOnRunEnd('first-ending-run', 'first message', 'run-r');
        // Run R misses its first check with only the first forward held.
        pubsub.owners.delete(key);
        await tick();
        // A second message goes to the same run R, which then loses the lease again: the first forward misses its
        // second check, the second forward only its first.
        await forwardOnRunEnd('second-ending-run', 'second message', 'run-r');
        pubsub.owners.delete(key);
        await tick();
        await vi.waitFor(() => expect(prompts().some(prompt => prompt.includes('first message'))).toBe(true));
        // The second forward is still held, so the next check, its second miss, probes for it; a wrongly queued copy
        // would have stopped the watcher instead.
        const probes = () => pubsub.publishedData.filter(data => data.type === 'forwarded-lease-probe').length;
        // The first message's own run has finished here, so nothing but the second probe holds the second message.
        await vi.waitFor(() =>
          expect(pubsub.publishedData.filter(data => data.type === 'run-completed')).toHaveLength(3),
        );
        await pubsub.flush();
        await nextTick();
        const probesBefore = probes();
        holdProbes = true;
        await tick();
        expect(probes()).toBeGreaterThan(probesBefore);
        // The first message ran once and, with its own probe still held, nothing ran the second.
        const turns = (contents: string) =>
          model.doStreamCalls.filter(call =>
            JSON.stringify((call.prompt as any[]).filter(message => message.role === 'user').at(-1)).includes(contents),
          ).length;
        await vi.waitFor(() => expect(heldProbes.length).toBeGreaterThan(0));
        expect(turns('first message')).toBe(1);
        expect(turns('second message')).toBe(0);
        // Its probe coming back takes it out of the held forwards: with nothing held the watcher stops, so no retry
        // probe follows, where a forward still held would be probed again within a few checks.
        holdProbes = false;
        const probesHeld = probes();
        for (const deliver of heldProbes.splice(0)) deliver();
        for (let i = 0; i < 8; i++) await tick();
        expect(probes()).toBe(probesHeld);
        expect(turns('first message')).toBe(1);
        await vi.waitFor(() => expect(turns('second message')).toBe(1));
        for (let i = 0; i < 4; i++) await tick();
        expect(turns('second message')).toBe(1);
      } finally {
        observer.unsubscribe();
        follower.resetForTests();
      }
    });

    /**
     * A follower on the process runtime that forwards messages to remote runs as earlier runs end. Probes on the
     * thread topic are held while `holdProbes` is set.
     */
    async function heldForwardFixture(name: string) {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const pubsub = new ControlledLeasePubSub();
      const scope = { resourceId: name, threadId: name };
      const key = `${scope.resourceId}\u0000${scope.threadId}`;
      const topic = agentThreadStreamTopicForKey(key);
      const model = createTextStreamModel('done');
      const agent = new Agent({ id: name, name, instructions: 'Test', model, memory: new MockMemory(), pubsub });
      const probes = { hold: false, held: [] as Array<() => void> };
      const subscribe = pubsub.subscribe.bind(pubsub);
      pubsub.subscribe = async (subscribedTopic, cb) =>
        subscribe(subscribedTopic, event => {
          if (probes.hold && subscribedTopic === topic && event.data?.type === 'forwarded-lease-probe') {
            probes.held.push(() => void cb(event));
            return;
          }
          return cb(event);
        });
      const follower = agentThreadStreamRuntime;
      const observer = await follower.subscribeToThread(agent, scope, pubsub);
      const tick = async () => {
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        await pubsub.flush();
        await nextTick();
      };
      const forwardOnRunEnd = async (endingRunId: string, contents: string, ownerRunId: string) => {
        pubsub.owners.set(key, endingRunId);
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId: endingRunId,
          data: {
            type: 'run-registered',
            runId: endingRunId,
            streamId: `${endingRunId}-stream`,
            streamSeq: 1,
            agentId: agent.id,
          },
        });
        await vi.waitFor(() => expect(observer.activeRunId()).toBe(endingRunId));
        await follower.queueMessage(agent, contents, scope, pubsub).accepted;
        pubsub.owners.set(key, ownerRunId);
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId: endingRunId,
          data: { type: 'run-completed', runId: endingRunId, streamId: `${endingRunId}-stream` },
        });
        await vi.waitFor(() =>
          expect(
            pubsub.publishedData.some(
              data =>
                data.type === 'signal-enqueued' &&
                data.runId === ownerRunId &&
                JSON.stringify(data.signal).includes(contents),
            ),
          ).toBe(true),
        );
        await pubsub.flush();
      };
      const published = () => pubsub.publishedData.filter(data => data.type === 'forwarded-lease-probe').length;
      const dispose = () => {
        observer.unsubscribe();
        follower.resetForTests();
      };
      return { pubsub, key, model, probes, tick, forwardOnRunEnd, published, dispose };
    }

    it('does not count a lease read that started before a forward was held as a miss of that forward', async () => {
      const { pubsub, key, model, tick, forwardOnRunEnd, published, dispose } =
        await heldForwardFixture('pre-insertion-sample');
      try {
        // The first forward goes to run Q, which holds the lease, so the watcher runs.
        await forwardOnRunEnd('first-ending-run', 'first message', 'run-q');
        // The next check samples the lease (Q) and stalls. While it is out, a second message is forwarded to run R.
        let releaseRead!: () => void;
        const readHeld = new Promise<void>(resolve => {
          releaseRead = resolve;
        });
        let readStarted = false;
        const readOwner = pubsub.getLeaseOwner.bind(pubsub);
        pubsub.getLeaseOwner = async (leaseKey: string) => {
          const owner = await readOwner(leaseKey);
          if (readStarted) return owner;
          readStarted = true;
          await readHeld;
          return owner;
        };
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        expect(readStarted).toBe(true);
        await forwardOnRunEnd('second-ending-run', 'second message', 'run-r');
        pubsub.owners.delete(key);
        releaseRead();
        await pubsub.flush();
        await nextTick();
        // That read sampled the lease before the second forward existed, so it is no miss of it: one check after it
        // is its first miss, and one miss does not probe.
        const before = published();
        await tick();
        expect(published()).toBe(before);
        expect(model.doStreamCalls).toHaveLength(0);
      } finally {
        dispose();
      }
    });

    it("does not count a lease read that started before the returned probe's read saw the run regain as a miss", async () => {
      const { pubsub, key, model, probes, tick, forwardOnRunEnd, published, dispose } =
        await heldForwardFixture('stale-watcher-miss');
      try {
        await forwardOnRunEnd('first-ending-run', 'first message', 'run-r');
        pubsub.owners.delete(key);
        await tick();
        // The second miss probes; the probe is held.
        probes.hold = true;
        await tick();
        expect(probes.held.length).toBeGreaterThan(0);
        // The next check samples the free lease and stalls.
        let releaseRead!: () => void;
        const readHeld = new Promise<void>(resolve => {
          releaseRead = resolve;
        });
        let readStarted = false;
        const readOwner = pubsub.getLeaseOwner.bind(pubsub);
        pubsub.getLeaseOwner = async (leaseKey: string) => {
          const owner = await readOwner(leaseKey);
          if (readStarted) return owner;
          readStarted = true;
          await readHeld;
          return owner;
        };
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        expect(readStarted).toBe(true);
        // R takes the lease back and the returned probe's read sees it, which ends the loss. R lets go again.
        pubsub.owners.set(key, 'run-r');
        for (const deliver of probes.held.splice(0)) deliver();
        await pubsub.flush();
        await nextTick();
        pubsub.owners.delete(key);
        // The stalled read sampled the lease before that regain, so it is no miss of the loss that follows: the next
        // check is the first, and one miss does not probe.
        releaseRead();
        await pubsub.flush();
        await nextTick();
        const before = published();
        await tick();
        expect(published()).toBe(before);
        expect(model.doStreamCalls).toHaveLength(0);
      } finally {
        dispose();
      }
    });

    it("ends every lease loss of the run the returned probe's read sees holding the lease", async () => {
      const { pubsub, key, model, probes, tick, forwardOnRunEnd, published, dispose } =
        await heldForwardFixture('probe-regain-all');
      try {
        await forwardOnRunEnd('first-ending-run', 'first message', 'run-r');
        // Run R misses a check with only the first forward held.
        pubsub.owners.delete(key);
        await tick();
        // A second message goes to R, which lets go again: the first forward misses its second check and probes, the
        // second only its first. The probe is held.
        await forwardOnRunEnd('second-ending-run', 'second message', 'run-r');
        probes.hold = true;
        pubsub.owners.delete(key);
        await tick();
        expect(probes.held.length).toBeGreaterThan(0);
        // R takes the lease back before the probe returns; only the probe's own read sees it.
        pubsub.owners.set(key, 'run-r');
        for (const deliver of probes.held.splice(0)) deliver();
        await pubsub.flush();
        await nextTick();
        // R lets go once more. Both forwards have now missed one check since that read saw R hold, so none probes.
        pubsub.owners.delete(key);
        const before = published();
        await tick();
        expect(published()).toBe(before);
        expect(model.doStreamCalls).toHaveLength(0);
      } finally {
        dispose();
      }
    });

    /**
     * A message forwarded to a run that dies without admitting it, while this runtime's thread reader reads each event,
     * in publish order, `lagChecks` lease checks after it was published, the broker loses the probes `lost` picks
     * (numbered from 0 in publish order), and publishing fails for every probe after the first `publishedProbes`.
     * Returns how many probes the forwarder published successfully.
     */
    async function recoverUnadmittedForward({
      lagChecks,
      lost = () => false,
      publishedProbes = Infinity,
    }: {
      lagChecks: number;
      lost?: (probe: number) => boolean;
      publishedProbes?: number;
    }) {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const pubsub = new ControlledLeasePubSub();
      const scope = { resourceId: 'lagging-probe', threadId: 'lagging-probe' };
      const key = `${scope.resourceId}\u0000${scope.threadId}`;
      const topic = agentThreadStreamTopicForKey(key);
      const runId = 'lagging-probe-run';
      const model = createTextStreamModel('recovered');
      const agent = new Agent({
        id: 'lagging-probe',
        name: 'Lagging probe',
        instructions: 'Test',
        model,
        memory: new MockMemory(),
        pubsub,
      });
      let checks = 0;
      const getLeaseOwner = pubsub.getLeaseOwner.bind(pubsub);
      pubsub.getLeaseOwner = async (leaseKey: string) => {
        if (new Error().stack?.includes('checkLease')) checks++;
        return getLeaseOwner(leaseKey);
      };
      const publish = pubsub.publish.bind(pubsub);
      let probesPublished = 0;
      pubsub.publish = async (publishedTopic, event) => {
        if (event.data?.type === 'forwarded-lease-probe' && probesPublished++ >= publishedProbes) {
          throw new Error('probe publish failed');
        }
        return publish(publishedTopic, event);
      };
      let lagging = false;
      const probeNumbers = new Map<string, number>();
      const held: Array<{ at: number; deliver: () => void }> = [];
      const subscribe = pubsub.subscribe.bind(pubsub);
      pubsub.subscribe = async (subscribedTopic, cb) =>
        subscribe(subscribedTopic, event => {
          if (subscribedTopic !== topic || (!lagging && held.length === 0)) return cb(event);
          if (event.data?.type === 'forwarded-lease-probe') {
            // Every reader of the thread misses a lost probe.
            const probeId = `${event.data.episodeId}:${event.data.seq}`;
            if (!probeNumbers.has(probeId)) probeNumbers.set(probeId, probeNumbers.size);
            if (lost(probeNumbers.get(probeId)!)) return;
          }
          held.push({ at: checks, deliver: () => void cb(event) });
        });
      const releaseDue = () => {
        while (held.length > 0 && checks - held[0]!.at >= lagChecks) held.shift()!.deliver();
      };
      const follower = new AgentThreadStreamRuntime();
      const observer = await follower.subscribeToThread(agent, scope, pubsub);
      try {
        pubsub.owners.set(key, 'old-remote-run');
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId: 'old-remote-run',
          data: {
            type: 'run-registered',
            runId: 'old-remote-run',
            streamId: 'old-stream',
            streamSeq: 1,
            agentId: agent.id,
          },
        });
        await vi.waitFor(() => expect(observer.activeRunId()).toBe('old-remote-run'));
        await follower.queueMessage(agent, 'recover me', scope, pubsub).accepted;
        pubsub.owners.set(key, runId);
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId: 'old-remote-run',
          data: { type: 'run-completed', runId: 'old-remote-run', streamId: 'old-stream' },
        });
        await vi.waitFor(() =>
          expect(pubsub.publishedData.some(data => data.type === 'signal-enqueued' && data.runId === runId)).toBe(true),
        );
        await pubsub.flush();
        // The run it went to dies without admitting it or publishing anything, and the reader falls behind.
        pubsub.owners.delete(key);
        lagging = true;
        for (let tick = 0; tick < lagChecks + 64 && model.doStreamCalls.length === 0; tick++) {
          await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
          await pubsub.flush();
          releaseDue();
          await pubsub.flush();
          await nextTick();
        }
        await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
        const probes = pubsub.publishedData.filter(data => data.type === 'forwarded-lease-probe').length;
        // Every later probe comes back too, and none of them runs it again.
        for (let tick = 0; tick < lagChecks + 2; tick++) {
          await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
          checks++;
          releaseDue();
          await pubsub.flush();
          await nextTick();
        }
        expect(held).toHaveLength(0);
        expect(model.doStreamCalls).toHaveLength(1);
        return probes;
      } finally {
        observer.unsubscribe();
        follower.resetForTests();
      }
    }

    it('drains an unadmitted message once while the forwarder reads the thread several lease checks behind', async () => {
      // Each probe comes back a check after the next one is published.
      expect(await recoverUnadmittedForward({ lagChecks: 6 })).toBeGreaterThan(1);
    });

    it('drains an unadmitted message once after the broker loses many probes in a row', async () => {
      expect(await recoverUnadmittedForward({ lagChecks: 0, lost: probe => probe < 9 })).toBe(10);
    });

    it('drains an unadmitted message once when retries fail to publish while the reader is far behind', async () => {
      // Eight probes are published and only the first comes back, after the retries started failing: a retry that never
      // reached the thread must not cost an earlier probe its validity.
      expect(await recoverUnadmittedForward({ lagChecks: 41, lost: probe => probe > 0, publishedProbes: 8 })).toBe(8);
    });

    it('drains an unadmitted message once while every retry publishes and the reader stays over forty checks behind', async () => {
      expect(await recoverUnadmittedForward({ lagChecks: 41 })).toBeGreaterThan(8);
      expect(await recoverUnadmittedForward({ lagChecks: 46 })).toBeGreaterThan(8);
    });

    it('drains an unadmitted message once while the reader stays two hundred checks behind', async () => {
      expect(await recoverUnadmittedForward({ lagChecks: 200 })).toBeGreaterThan(40);
    });

    it('ignores a late probe from a lease loss that ended before the current one', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const pubsub = new ControlledLeasePubSub();
      const scope = { resourceId: 'stale-episode', threadId: 'stale-episode' };
      const key = `${scope.resourceId}\u0000${scope.threadId}`;
      const topic = agentThreadStreamTopicForKey(key);
      const runId = 'stale-episode-run';
      const model = createTextStreamModel('should not run');
      const agent = new Agent({
        id: 'stale-episode',
        name: 'Stale episode',
        instructions: 'Test',
        model,
        memory: new MockMemory(),
        pubsub,
      });
      const heldProbes: Array<{ episodeId: string; deliver: () => void }> = [];
      const subscribe = pubsub.subscribe.bind(pubsub);
      pubsub.subscribe = async (subscribedTopic, cb) =>
        subscribe(subscribedTopic, event => {
          if (subscribedTopic === topic && event.data?.type === 'forwarded-lease-probe') {
            heldProbes.push({ episodeId: event.data.episodeId, deliver: () => void cb(event) });
            return;
          }
          return cb(event);
        });
      const tick = async () => {
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        await pubsub.flush();
        await nextTick();
      };
      const follower = new AgentThreadStreamRuntime();
      const observer = await follower.subscribeToThread(agent, scope, pubsub);
      try {
        pubsub.owners.set(key, 'old-remote-run');
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId: 'old-remote-run',
          data: {
            type: 'run-registered',
            runId: 'old-remote-run',
            streamId: 'old-stream',
            streamSeq: 1,
            agentId: agent.id,
          },
        });
        await vi.waitFor(() => expect(observer.activeRunId()).toBe('old-remote-run'));
        await follower.queueMessage(agent, 'admitted elsewhere', scope, pubsub).accepted;
        pubsub.owners.set(key, runId);
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId: 'old-remote-run',
          data: { type: 'run-completed', runId: 'old-remote-run', streamId: 'old-stream' },
        });
        await vi.waitFor(() =>
          expect(pubsub.publishedData.some(data => data.type === 'signal-enqueued' && data.runId === runId)).toBe(true),
        );
        const signalId = pubsub.publishedData.find(data => data.type === 'signal-enqueued' && data.runId === runId)!
          .signal.id;
        await pubsub.flush();
        // First lease loss: a probe is published and stays in flight.
        pubsub.owners.delete(key);
        for (let i = 0; i < 8 && heldProbes.length === 0; i++) await tick();
        expect(heldProbes.length).toBeGreaterThan(0);
        const staleEpisode = heldProbes[0]!.episodeId;
        // The run takes the lease back, which ends that loss, then lets go again before admitting.
        pubsub.owners.set(key, runId);
        await tick();
        pubsub.owners.delete(key);
        for (let i = 0; i < 8 && !heldProbes.some(probe => probe.episodeId !== staleEpisode); i++) await tick();
        expect(heldProbes.some(probe => probe.episodeId !== staleEpisode)).toBe(true);
        // The first loss's probe arrives late; the run admitted the message after it, so it must not queue it.
        // Every subscriber of the thread gets its own copy.
        const stale = heldProbes.filter(probe => probe.episodeId === staleEpisode);
        for (const probe of stale) probe.deliver();
        await pubsub.flush();
        await nextTick();
        expect(model.doStreamCalls).toHaveLength(0);
        await pubsub.publish(topic, {
          type: 'agent.thread-stream',
          runId,
          data: { type: 'user-message-admitted', signalId, admittedRunId: runId },
        });
        await pubsub.flush();
        for (const probe of heldProbes.filter(probe => !stale.includes(probe))) probe.deliver();
        for (let i = 0; i < 12; i++) await tick();
        expect(model.doStreamCalls).toHaveLength(0);
      } finally {
        observer.unsubscribe();
        follower.resetForTests();
      }
    });

    it('keeps a run that took the thread again while the lease was being read', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const pubsub = new ControlledLeasePubSub();
      const scope = { resourceId: 'retaken-remote', threadId: 'retaken-remote' };
      const key = `${scope.resourceId}\u0000${scope.threadId}`;
      const runId = 'retaken-remote-run';
      const model = createTextStreamModel('too early');
      const agent = new Agent({
        id: 'retaken-remote',
        name: 'Retaken remote',
        instructions: 'Test',
        model,
        memory: new MockMemory(),
        pubsub,
      });
      const follower = new AgentThreadStreamRuntime();
      const observer = await follower.subscribeToThread(agent, scope, pubsub);
      let resumed: Awaited<ReturnType<typeof follower.subscribeToThread>> | undefined;
      const tick = async () => {
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        await pubsub.flush();
        await nextTick();
      };
      try {
        pubsub.owners.set(key, 'old-remote-run');
        await pubsub.publish(agentThreadStreamTopicForKey(key), {
          type: 'agent.thread-stream',
          runId: 'old-remote-run',
          data: {
            type: 'run-registered',
            runId: 'old-remote-run',
            streamId: 'old-stream',
            streamSeq: 1,
            agentId: agent.id,
          },
        });
        await vi.waitFor(() => expect(observer.activeRunId()).toBe('old-remote-run'));
        await follower.queueMessage(agent, 'wait for me', scope, pubsub).accepted;
        pubsub.owners.set(key, runId);
        await pubsub.publish(agentThreadStreamTopicForKey(key), {
          type: 'agent.thread-stream',
          runId: 'old-remote-run',
          data: { type: 'run-completed', runId: 'old-remote-run', streamId: 'old-stream' },
        });
        await vi.waitFor(() =>
          expect(pubsub.publishedData.some(data => data.type === 'signal-enqueued' && data.runId === runId)).toBe(true),
        );
        await pubsub.publish(agentThreadStreamTopicForKey(key), {
          type: 'agent.thread-stream',
          runId,
          data: { type: 'run-registered', runId, streamId: 'remote-stream', streamSeq: 1, agentId: agent.id },
        });
        await vi.waitFor(() => expect(observer.activeRunId()).toBe(runId));
        observer.unsubscribe();
        pubsub.owners.delete(key);
        await tick();

        // The second missing-lease read is in flight when the run takes the thread again on a new stream.
        resumed = await follower.subscribeToThread(agent, scope, pubsub);
        await pubsub.flush();
        await new Promise(resolve => setTimeout(resolve, 20));
        const readOwner = pubsub.getLeaseOwner.bind(pubsub);
        let releaseRead!: () => void;
        const readHeld = new Promise<void>(resolve => {
          releaseRead = resolve;
        });
        let readStarted!: () => void;
        const started = new Promise<void>(resolve => {
          readStarted = resolve;
        });
        let holdNext = true;
        pubsub.getLeaseOwner = async (leaseKey: string) => {
          const owner = await readOwner(leaseKey);
          if (!holdNext) return owner;
          holdNext = false;
          readStarted();
          await readHeld;
          return owner;
        };
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        await started;
        pubsub.owners.set(key, runId);
        await pubsub.publish(agentThreadStreamTopicForKey(key), {
          type: 'agent.thread-stream',
          runId,
          data: { type: 'run-registered', runId, streamId: 'resumed-stream', streamSeq: 1, agentId: agent.id },
        });
        await pubsub.flush();
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(resumed.activeRunId()).toBe(runId);
        releaseRead();
        await pubsub.flush();
        await nextTick();
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(resumed.activeRunId()).toBe(runId);
        expect(model.doStreamCalls).toHaveLength(0);
      } finally {
        resumed?.unsubscribe();
        observer.unsubscribe();
        follower.resetForTests();
      }
    });

    it('still drains when another run starts and ends while the lease is being read', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const pubsub = new ControlledLeasePubSub();
      const scope = { resourceId: 'passing-remote', threadId: 'passing-remote' };
      const key = `${scope.resourceId}\u0000${scope.threadId}`;
      const runId = 'passing-remote-run';
      const model = createTextStreamModel('answer');
      const agent = new Agent({
        id: 'passing-remote',
        name: 'Passing remote',
        instructions: 'Test',
        model,
        memory: new MockMemory(),
        pubsub,
      });
      const follower = new AgentThreadStreamRuntime();
      const observer = await follower.subscribeToThread(agent, scope, pubsub);
      let resumed: Awaited<ReturnType<typeof follower.subscribeToThread>> | undefined;
      const tick = async () => {
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        await pubsub.flush();
        await nextTick();
      };
      try {
        pubsub.owners.set(key, 'old-remote-run');
        await pubsub.publish(agentThreadStreamTopicForKey(key), {
          type: 'agent.thread-stream',
          runId: 'old-remote-run',
          data: {
            type: 'run-registered',
            runId: 'old-remote-run',
            streamId: 'old-stream',
            streamSeq: 1,
            agentId: agent.id,
          },
        });
        await vi.waitFor(() => expect(observer.activeRunId()).toBe('old-remote-run'));
        await follower.queueMessage(agent, 'wait for me', scope, pubsub).accepted;
        pubsub.owners.set(key, runId);
        await pubsub.publish(agentThreadStreamTopicForKey(key), {
          type: 'agent.thread-stream',
          runId: 'old-remote-run',
          data: { type: 'run-completed', runId: 'old-remote-run', streamId: 'old-stream' },
        });
        await vi.waitFor(() =>
          expect(pubsub.publishedData.some(data => data.type === 'signal-enqueued' && data.runId === runId)).toBe(true),
        );
        await pubsub.publish(agentThreadStreamTopicForKey(key), {
          type: 'agent.thread-stream',
          runId,
          data: { type: 'run-registered', runId, streamId: 'remote-stream', streamSeq: 1, agentId: agent.id },
        });
        await vi.waitFor(() => expect(observer.activeRunId()).toBe(runId));
        observer.unsubscribe();
        pubsub.owners.delete(key);
        await tick();

        // The second missing-lease read is in flight when the run takes the thread again on a new stream.
        resumed = await follower.subscribeToThread(agent, scope, pubsub);
        await pubsub.flush();
        await new Promise(resolve => setTimeout(resolve, 20));
        const readOwner = pubsub.getLeaseOwner.bind(pubsub);
        let releaseRead!: () => void;
        const readHeld = new Promise<void>(resolve => {
          releaseRead = resolve;
        });
        let readStarted!: () => void;
        const started = new Promise<void>(resolve => {
          readStarted = resolve;
        });
        let holdNext = true;
        pubsub.getLeaseOwner = async (leaseKey: string) => {
          const owner = await readOwner(leaseKey);
          if (!holdNext) return owner;
          holdNext = false;
          readStarted();
          await readHeld;
          return owner;
        };
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        await started;
        // Another remote run takes the thread and finishes while the read is held, so the stream slot is now empty.
        pubsub.owners.set(key, 'passing-run');
        await pubsub.publish(agentThreadStreamTopicForKey(key), {
          type: 'agent.thread-stream',
          runId: 'passing-run',
          data: {
            type: 'run-registered',
            runId: 'passing-run',
            streamId: 'passing-stream',
            streamSeq: 1,
            agentId: agent.id,
          },
        });
        await pubsub.flush();
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(resumed.activeRunId()).toBe('passing-run');
        await pubsub.publish(agentThreadStreamTopicForKey(key), {
          type: 'agent.thread-stream',
          runId: 'passing-run',
          data: { type: 'run-completed', runId: 'passing-run', streamId: 'passing-stream' },
        });
        pubsub.owners.delete(key);
        await pubsub.flush();
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(resumed.activeRunId()).toBeNull();
        expect(model.doStreamCalls).toHaveLength(0);
        releaseRead();

        // The requeued message is the only thing left; with the thread idle it must run now.
        await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(1));
        expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain('wait for me');
      } finally {
        resumed?.unsubscribe();
        observer.unsubscribe();
        follower.resetForTests();
      }
    });

    it('counts a slow lease read once when the next check comes due before it returns', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const { scope, pubsub, model, stream, getStreamCount, deliver, releaseFollowUp, cleanup } =
        await forwardToFollowUpRun('slow-lease-read', { silentRunEnds: true });
      try {
        // As above: a registration handled after the run ended would mark it active again, and the swallowed run-end
        // event is the only thing that could clear it, so the next run would wait out a whole lease TTL.
        await vi.waitFor(() =>
          expect(pubsub.publishedData.some(data => data.type === 'run-registered' && data.runId !== stream.runId)).toBe(
            true,
          ),
        );
        await pubsub.flush();
        await nextTick();
        releaseFollowUp();
        await vi.waitFor(() => expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined());
        deliver();
        await nextTick();
        expect(getStreamCount()).toBe(2);
        pubsub.ownerReadDelayMs = 100;
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        await new Promise(resolve => setTimeout(resolve, 250));
        // Both ticks came due during one read, which is one check: the lease is not yet missing twice.
        expect(getStreamCount()).toBe(2);
        pubsub.ownerReadDelayMs = 0;
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        await vi.waitFor(() => expect(getStreamCount()).toBe(3));
        expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain('idle B');
      } finally {
        cleanup();
      }
    });

    it('keeps checking the lease after a read that never returns', async () => {
      // The read deadline is a timer too; time also runs on its own so the pubsub's zero-delay deliveries go out.
      vi.useFakeTimers({
        toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
        shouldAdvanceTime: true,
      });
      const { scope, pubsub, model, getStreamCount, deliver, releaseFollowUp, cleanup } = await forwardToFollowUpRun(
        'hung-lease-read',
        { silentRunEnds: true },
      );
      const getLeaseOwner = pubsub.getLeaseOwner.bind(pubsub);
      try {
        releaseFollowUp();
        await vi.waitFor(() => expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined());
        deliver();
        await vi.advanceTimersByTimeAsync(0);
        expect(getStreamCount()).toBe(2);
        // The first lease read hangs forever; later reads answer.
        let hung = false;
        pubsub.getLeaseOwner = key => {
          if (!hung) {
            hung = true;
            return new Promise<string | undefined>(() => {});
          }
          return getLeaseOwner(key);
        };
        for (let tick = 0; tick < 5 && getStreamCount() < 3; tick++) {
          await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        }
        expect(hung).toBe(true);
        await vi.waitFor(() => expect(getStreamCount()).toBe(3));
        expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain('idle B');
      } finally {
        pubsub.getLeaseOwner = getLeaseOwner;
        cleanup();
      }
    });

    it('keeps checking the lease after a probe publish that never settles', async () => {
      // The publish deadline is a timer too; time also runs on its own so the pubsub's zero-delay deliveries go out.
      vi.useFakeTimers({
        toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
        shouldAdvanceTime: true,
      });
      const { scope, pubsub, model, getStreamCount, deliver, releaseFollowUp, cleanup } = await forwardToFollowUpRun(
        'hung-probe-publish',
        { silentRunEnds: true },
      );
      const publish = pubsub.publish.bind(pubsub);
      try {
        // The first probe publish hangs forever; later ones go through.
        let hung = false;
        pubsub.publish = (topic, event, options) => {
          if (!hung && event.data?.type === 'forwarded-lease-probe') {
            hung = true;
            return new Promise<void>(() => {});
          }
          return publish(topic, event, options);
        };
        releaseFollowUp();
        await vi.waitFor(() => expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined());
        deliver();
        await vi.advanceTimersByTimeAsync(0);
        expect(getStreamCount()).toBe(2);
        for (let tick = 0; tick < 8 && getStreamCount() < 3; tick++) {
          await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        }
        expect(hung).toBe(true);
        await vi.waitFor(() => expect(getStreamCount()).toBe(3));
        expect(JSON.stringify(model.doStreamCalls[2]?.prompt)).toContain('idle B');
      } finally {
        pubsub.publish = publish;
        cleanup();
      }
    });

    it('retries a probe stuck behind an earlier append without queueing another behind it', async () => {
      vi.useFakeTimers({
        toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
        shouldAdvanceTime: true,
      });
      const { scope, pubsub, agent, model, follower, getStreamCount, deliver, releaseFollowUp, cleanup } =
        await forwardToFollowUpRun('probe-behind-append', { silentRunEnds: true });
      const publish = pubsub.publish.bind(pubsub);
      const doStream = model.doStream.bind(model);
      let releaseAppend!: () => void;
      const appendReleased = new Promise<void>(resolve => {
        releaseAppend = resolve;
      });
      let releaseC!: () => void;
      const cReleased = new Promise<void>(resolve => {
        releaseC = resolve;
      });
      let held = false;
      const probeSeqs: number[] = [];
      const race = Promise.race.bind(Promise);
      const waits = new Map<unknown, number>();
      // Counts the awaited promise of each race, not its deadline.
      const raceSpy = vi.spyOn(Promise, 'race').mockImplementation(((values: Iterable<unknown>) => {
        const [awaited] = values;
        waits.set(awaited, (waits.get(awaited) ?? 0) + 1);
        return race(values);
      }) as typeof Promise.race);
      try {
        // The follower's own run of a second message keeps the thread; the admission of a third message into it
        // (its pending announcement) retries its append until the test lets it land, and the probes the follower sends meanwhile wait behind it.
        let cStarted = false;
        model.doStream = async options => {
          if (!cStarted) {
            cStarted = true;
            await cReleased;
          }
          return doStream(options);
        };
        pubsub.publish = async (topic, event, options) => {
          if (
            event.data?.type === 'user-message-presentation' &&
            event.data.chunk?.type === 'data-user-message-pending'
          ) {
            held = true;
            await appendReleased;
          }
          if (event.data?.type === 'forwarded-lease-probe') probeSeqs.push(event.data.seq);
          return publish(topic, event, options);
        };
        releaseFollowUp();
        await vi.waitFor(() => expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined());
        deliver();
        await vi.advanceTimersByTimeAsync(0);
        expect(getStreamCount()).toBe(2);
        void follower.queueMessage(agent, 'idle C', scope, pubsub).accepted.catch(() => {});
        await vi.waitFor(() => expect(cStarted).toBe(true));
        void follower
          .sendSignal(agent, { type: 'user-message', contents: 'idle D' }, scope, pubsub)
          .accepted.catch(() => {});
        await vi.waitFor(() => expect(held).toBe(true));
        // Every wait on a promise that has not settled stays attached to it, so count how often each is waited on.
        for (let tick = 0; tick < 12; tick++) await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS);
        raceSpy.mockRestore();
        expect(probeSeqs).toEqual([]);
        // The probe stuck behind the append is the one raced promise still pending; it was waited on once, not again
        // on every retry.
        const pending = Symbol('pending');
        const stillPending: unknown[] = [];
        for (const value of waits.keys()) {
          if ((await race([value, Promise.resolve(pending)]).catch(() => undefined)) === pending)
            stillPending.push(value);
        }
        expect(stillPending).toHaveLength(1);
        expect(waits.get(stillPending[0])).toBe(1);
        expect(Math.max(...waits.values())).toBe(1);
        releaseAppend();
        await vi.waitFor(() => expect(probeSeqs.length).toBeGreaterThan(0));
        await pubsub.flush();
        await vi.advanceTimersByTimeAsync(0);
        // Every retry behind the append joined the one probe already there: one probe left, the first made.
        expect(probeSeqs).toEqual([1]);
      } finally {
        raceSpy.mockRestore();
        releaseAppend();
        releaseC();
        pubsub.publish = publish;
        model.doStream = doStream;
        cleanup();
      }
    });

    it('keeps counting a forwarded message while it waits for the owner', async () => {
      const counts: number[] = [];
      const { getStreamCount, deliver, releaseFollowUp, cleanup } = await forwardToFollowUpRun('counted-forward', {
        queueOwnerId: 'group',
        counts,
      });
      try {
        // Moving from the queue to the held forward is not a change listeners should see.
        expect(counts).toEqual([0, 1]);
        deliver();
        releaseFollowUp();
        await vi.waitFor(() => expect(getStreamCount()).toBe(3));
        await vi.waitFor(() => expect(counts.at(-1)).toBe(0));
        expect(counts).toEqual([0, 1, 0]);
      } finally {
        cleanup();
      }
    });
  });

  it('does not recursively retry a cancelled follow-up whose preparation also fails', async () => {
    const scope = { resourceId: 'failed-recovery-user', threadId: 'failed-recovery-thread' };
    const pubsub = new ControlledLeasePubSub();
    const memory = new MockMemory();
    const model = createTextStreamModel('recovered answer');
    let preparing!: () => void;
    const started = new Promise<void>(resolve => {
      preparing = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    let preparations = 0;
    const agent = new Agent({
      id: 'failed-recovery',
      name: 'Failed recovery',
      memory,
      model,
      pubsub,
      instructions: async () => {
        preparations++;
        if (preparations === 1) {
          preparing();
          await gate;
          throw new Error('Initial preparation failed');
        }
        if (preparations === 2) {
          expect(subscription.abort()).toBe(true);
          throw new Error('Follow-up preparation failed');
        }
        return 'Test';
      },
    });
    const subscription = await agent.subscribeToThread(scope);
    const first = agent.stream('first', { memory: { resource: scope.resourceId, thread: scope.threadId } });
    void first.catch(() => {});
    try {
      await started;
      await agent.sendSignal({ type: 'user-message', contents: 'preserved A' }, scope).accepted;
      await agent.sendSignal({ type: 'user-message', contents: 'preserved B' }, scope).accepted;
      expect(subscription.abort()).toBe(true);
      release();
      await expect(first).rejects.toThrow('Initial preparation failed');
      await vi.waitFor(() =>
        expect(
          pubsub.publishedData.some(
            data => data.type === 'run-failed' && data.error.includes('Follow-up preparation failed'),
          ),
        ).toBe(true),
      );
      await vi.waitFor(() => expect(pubsub.owners.get(`${scope.resourceId}\u0000${scope.threadId}`)).toBeUndefined());
      expect(preparations).toBe(2);
      expect(model.doStreamCalls).toHaveLength(0);
      const recovered = await agent.stream('natural next turn', {
        memory: { resource: scope.resourceId, thread: scope.threadId },
      });
      await recovered.text;
      await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
      expect(preparations).toBe(3);
      const { messages } = await memory.recall(scope);
      const preserved = messages.flatMap(message =>
        message.content.parts.flatMap(part =>
          part.type === 'text' && ['preserved A', 'preserved B'].includes(part.text) ? [part.text] : [],
        ),
      );
      expect(preserved).toEqual(['preserved A', 'preserved B']);
      expect(model.doStreamCalls).toHaveLength(2);
      expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('preserved A');
      expect(JSON.stringify(model.doStreamCalls[1]?.prompt)).toContain('preserved B');
    } finally {
      release();
      subscription.unsubscribe();
    }
  });

  it('executes forwarded messages once on a real winner after an aborted owner loses its lease', async () => {
    const scope = { resourceId: 'real-winner-user', threadId: 'real-winner-thread' };
    const key = `${scope.resourceId}\u0000${scope.threadId}`;
    const pubsub = new ControlledLeasePubSub();
    const owner = new AgentThreadStreamRuntime();
    const memory = new MockMemory();
    const model = createTextStreamModel('winner answer');
    let preparing!: () => void;
    const preparingWinner = new Promise<void>(resolve => {
      preparing = resolve;
    });
    let releaseWinner!: () => void;
    const winnerGate = new Promise<void>(resolve => {
      releaseWinner = resolve;
    });
    const agent = new Agent({
      id: 'real-winner',
      name: 'Real winner',
      model,
      memory,
      pubsub,
      instructions: async () => {
        preparing();
        await winnerGate;
        return 'Test';
      },
    });
    const ownerSubscription = await owner.subscribeToThread(agent, scope, pubsub);
    const winnerSubscription = await agent.subscribeToThread(scope);
    let finishOwner!: () => void;
    const ownerFinished = new Promise<void>(resolve => {
      finishOwner = resolve;
    });
    const oldRunId = 'aborted-losing-owner';
    const winnerRunId = 'real-winning-run';
    const options = owner.prepareRunOptions(
      { runId: oldRunId, memory: { resource: scope.resourceId, thread: scope.threadId } },
      pubsub,
    );
    await owner.registerRun(
      agent,
      {
        runId: oldRunId,
        status: 'running',
        fullStream: (async function* () {})(),
        _waitUntilFinished: () => ownerFinished,
      } as any,
      options,
      pubsub,
    );
    let releaseTransfer!: () => void;
    const transferGate = new Promise<void>(resolve => {
      releaseTransfer = resolve;
    });
    let transferring!: () => void;
    const transferStarted = new Promise<void>(resolve => {
      transferring = resolve;
    });
    try {
      const pending = owner.sendSignal(agent, { type: 'user-message', contents: 'pending A' }, scope, pubsub);
      await pending.accepted;
      const idle = owner.queueMessage(agent, 'idle B', scope, pubsub);
      await idle.accepted;
      pubsub.transferLeaseWait = transferGate;
      pubsub.onTransferLease = transferring;
      expect(ownerSubscription.abort()).toBe(true);
      finishOwner();
      await transferStarted;
      pubsub.owners.set(key, winnerRunId);
      const winning = agent.stream('winner input', {
        runId: winnerRunId,
        memory: { resource: scope.resourceId, thread: scope.threadId },
      });
      await preparingWinner;
      releaseTransfer();
      await vi.waitFor(() =>
        expect(
          pubsub.publishedData.filter(
            data =>
              data.type === 'signal-enqueued' &&
              data.runId === winnerRunId &&
              [pending.signal.id, idle.signal.id].includes(data.signal.id),
          ),
        ).toHaveLength(2),
      );
      await pubsub.flush();
      expect(model.doStreamCalls).toHaveLength(0);
      releaseWinner();
      const output = await winning;
      await output.text;
      await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
      expect(model.doStreamCalls).toHaveLength(2);
      const prompt = JSON.stringify(model.doStreamCalls[1]?.prompt);
      expect(prompt.match(/pending A/g)).toHaveLength(1);
      expect(prompt.match(/idle B/g)).toHaveLength(1);
      const { messages } = await memory.recall(scope);
      const delivered = messages.flatMap(message =>
        message.content.parts.flatMap(part =>
          part.type === 'text' && ['pending A', 'idle B'].includes(part.text) ? [part.text] : [],
        ),
      );
      expect(delivered).toEqual(['pending A', 'idle B']);
      expect(messages.filter(message => message.role === 'assistant')).toHaveLength(2);
      await vi.waitFor(() => expect(pubsub.owners.get(key)).toBeUndefined());
      const next = await agent.stream('after handoff', {
        memory: { resource: scope.resourceId, thread: scope.threadId },
      });
      await next.text;
      expect(model.doStreamCalls).toHaveLength(3);
      await vi.waitFor(() => expect(pubsub.owners.get(key)).toBeUndefined());
    } finally {
      finishOwner();
      releaseTransfer();
      releaseWinner();
      ownerSubscription.unsubscribe();
      winnerSubscription.unsubscribe();
    }
  });

  it.each(['retain', 'lose'] as const)(
    'preserves queued input when abort %s ownership during a delayed handoff',
    async ownership => {
      const scope = { resourceId: 'abort-handoff-user', threadId: `abort-handoff-${ownership}` };
      const key = `${scope.resourceId}\u0000${scope.threadId}`;
      const pubsub = new ControlledLeasePubSub();
      const memory = new MockMemory();
      const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel(
        'first response',
        'queued response',
      );
      const agent = new Agent({
        id: 'abort-handoff',
        name: 'Abort handoff',
        instructions: 'Test',
        model,
        memory,
        pubsub,
      });
      const subscription = await agent.subscribeToThread(scope);
      const winner = new AgentThreadStreamRuntime();
      const winnerSubscription = await winner.subscribeToThread(agent, scope, pubsub);
      const stream = await agent.stream('first', { memory: { resource: scope.resourceId, thread: scope.threadId } });
      let releaseTransfer!: () => void;
      const transferGate = new Promise<void>(resolve => {
        releaseTransfer = resolve;
      });
      let transferStarted!: () => void;
      const transferring = new Promise<void>(resolve => {
        transferStarted = resolve;
      });
      let finishWinner!: () => void;
      const winnerFinished = new Promise<void>(resolve => {
        finishWinner = resolve;
      });
      const winnerRunId = 'competing-abort-winner';
      try {
        await vi.waitFor(() => expect(getStreamCount()).toBe(1));
        const pending = agent.sendSignal({ type: 'user-message', contents: 'pending A' }, scope);
        await pending.accepted;
        const idle = agent.queueMessage('idle B', scope);
        await idle.accepted;
        pubsub.transferLeaseWait = transferGate;
        pubsub.onTransferLease = transferStarted;
        expect(subscription.abort()).toBe(true);
        releaseFirst();
        await transferring;
        expect(getStreamCount()).toBe(1);
        if (ownership === 'lose') {
          pubsub.owners.set(key, winnerRunId);
          await winner.registerRun(
            agent,
            {
              runId: winnerRunId,
              status: 'running',
              fullStream: (async function* () {})(),
              _waitUntilFinished: () => winnerFinished,
            } as any,
            { runId: winnerRunId, memory: { resource: scope.resourceId, thread: scope.threadId } },
            pubsub,
          );
        }
        releaseTransfer();
        if (ownership === 'lose') {
          await vi.waitFor(() =>
            expect(
              pubsub.publishedData.filter(
                data =>
                  data.type === 'signal-enqueued' && data.runId === winnerRunId && data.signal.id === pending.signal.id,
              ),
            ).toHaveLength(1),
          );
          await vi.waitFor(() =>
            expect(
              pubsub.publishedData.filter(
                data =>
                  data.type === 'signal-enqueued' && data.runId === winnerRunId && data.signal.id === idle.signal.id,
              ),
            ).toHaveLength(1),
          );
          await pubsub.flush();
          // Pending input joins the winner's turn; queued input waits for it to end.
          expect(winner.drainPendingSignals(winnerRunId, pubsub).map(signal => signal.id)).toEqual([pending.signal.id]);
          expect(winner.drainPendingSignals(winnerRunId, pubsub)).toEqual([]);
          expect(getStreamCount()).toBe(1);
          expect(pubsub.owners.get(key)).toBe(winnerRunId);
          finishWinner();
        }
        await stream.text;
        await vi.waitFor(() => expect(getStreamCount()).toBe(ownership === 'lose' ? 2 : 3));
        await vi.waitFor(() => expect(pubsub.owners.get(key)).toBeUndefined());
        const prompts = model.doStreamCalls.slice(1).map(call => JSON.stringify(call.prompt));
        if (ownership === 'lose') {
          // "idle B" gets its own turn once the winner ends.
          expect(prompts.at(-1)).toContain('idle B');
          expect(prompts.at(-1)).not.toContain('pending A');
        }
        if (ownership === 'retain') {
          expect(prompts[0]).toContain('pending A');
          expect(prompts[0]).not.toContain('idle B');
          expect(prompts.at(-1)).toContain('idle B');
        }
        await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
      } finally {
        releaseFirst();
        releaseTransfer();
        finishWinner();
        subscription.unsubscribe();
        winnerSubscription.unsubscribe();
      }
    },
  );

  describe.each(['sendSignal', 'queueMessage'] as const)('pending %s cancellation', enqueue => {
    it.each(['none', 'thread', 'upstream'] as const)(
      'answers the follow-up after %s cancellation',
      async cancellation => {
        const scope = { resourceId: 'abort-queue-user', threadId: `abort-${enqueue}-${cancellation}` };
        const pubsub = new EventEmitterPubSub();
        const memory = new MockMemory();
        const upstream = new AbortController();
        const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel(
          'first response',
          'follow-up response',
        );
        const agent = new Agent({
          id: 'abort-queue',
          name: 'Abort queue',
          instructions: 'Test',
          model,
          memory,
          pubsub,
        });
        const subscription = await agent.subscribeToThread(scope);
        const stream = await agent.stream('first', {
          memory: { thread: scope.threadId, resource: scope.resourceId },
          abortSignal: upstream.signal,
        });

        try {
          await vi.waitFor(() => expect(getStreamCount()).toBe(1));
          const queued =
            enqueue === 'queueMessage'
              ? agent.queueMessage('follow-up', scope)
              : agent.sendSignal({ type: 'user-message', contents: 'follow-up' }, scope);
          await queued.accepted;
          if (cancellation === 'thread') expect(subscription.abort()).toBe(true);
          if (cancellation === 'upstream') upstream.abort();
          releaseFirst();
          await stream.text;

          await vi.waitFor(async () => {
            const { messages } = await memory.recall(scope);
            const followUps = messages.filter(message =>
              message.content.parts.some(part => part.type === 'text' && part.text === 'follow-up'),
            );
            expect(followUps).toHaveLength(1);
            expect(messages.at(-1)).toMatchObject({
              role: 'assistant',
              content: {
                parts: expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'follow-up response' })]),
              },
            });
          });
          expect(getStreamCount()).toBe(2);
          await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
        } finally {
          releaseFirst();
          subscription.unsubscribe();
        }
      },
    );
  });

  it('preserves an explicitly supplied queued-message abort signal while allowing later queued work', async () => {
    const scope = { resourceId: 'explicit-abort-user', threadId: 'explicit-abort-thread' };
    const pubsub = new EventEmitterPubSub();
    const memory = new MockMemory();
    const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel(
      'first response',
      'surviving response',
    );
    const agent = new Agent({
      id: 'explicit-abort',
      name: 'Explicit abort',
      instructions: 'Test',
      model,
      memory,
      pubsub,
    });
    const subscription = await agent.subscribeToThread(scope);
    const stream = await agent.stream('first', { memory: { thread: scope.threadId, resource: scope.resourceId } });
    const queuedAbort = new AbortController();

    try {
      await vi.waitFor(() => expect(getStreamCount()).toBe(1));
      await agent.queueMessage('cancelled follow-up', {
        ...scope,
        ifIdle: { streamOptions: { abortSignal: queuedAbort.signal } },
      }).accepted;
      await agent.queueMessage('surviving follow-up', scope).accepted;
      queuedAbort.abort();
      expect(subscription.abort()).toBe(true);
      releaseFirst();
      await stream.text;

      await vi.waitFor(async () => {
        const { messages } = await memory.recall(scope);
        expect(messages.at(-1)).toMatchObject({
          role: 'assistant',
          content: { parts: [expect.objectContaining({ type: 'text', text: 'surviving response' })] },
        });
      });
      expect(getStreamCount()).toBe(2);
      const prompt = model.doStreamCalls[1]?.prompt;
      expect(prompt?.at(-1)).toMatchObject({
        role: 'user',
        content: expect.arrayContaining([
          expect.objectContaining({ type: 'text', text: expect.stringContaining('surviving follow-up') }),
        ]),
      });
      await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
    } finally {
      releaseFirst();
      subscription.unsubscribe();
    }
  });

  it('answers every signal sent to an aborted run in one follow-up run, then queued messages one at a time', async () => {
    const scope = { resourceId: 'abort-batch-user', threadId: 'abort-batch-thread' };
    const pubsub = new EventEmitterPubSub();
    const { model, releaseFirst, getStreamCount } = createBlockingFirstTextStreamModel('first', 'next');
    const agent = new Agent({
      id: 'abort-batch',
      name: 'Abort batch',
      instructions: 'Test',
      model,
      memory: new MockMemory(),
      pubsub,
    });
    const subscription = await agent.subscribeToThread(scope);
    const stream = await agent.stream('initial', { memory: { thread: scope.threadId, resource: scope.resourceId } });

    try {
      await vi.waitFor(() => expect(getStreamCount()).toBe(1));
      for (const contents of ['sent A', 'sent B', 'sent C']) {
        await agent.sendSignal({ type: 'user-message', contents }, scope).accepted;
      }
      await agent.queueMessage('queued X', scope).accepted;
      await agent.queueMessage('queued Y', scope).accepted;
      expect(subscription.abort()).toBe(true);
      releaseFirst();
      await stream.text;

      await vi.waitFor(() => expect(getStreamCount()).toBe(4));
      await vi.waitFor(() => expect(agentThreadStreamRuntime.getActiveThreadRunId(scope, pubsub)).toBeUndefined());
      expect(getStreamCount()).toBe(4);

      const followUp = JSON.stringify(model.doStreamCalls[1]?.prompt);
      const positions = ['sent A', 'sent B', 'sent C'].map(contents => followUp.indexOf(contents));
      expect(positions.every(position => position >= 0)).toBe(true);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
      expect(followUp).not.toContain('queued X');

      const queuedX = JSON.stringify(model.doStreamCalls[2]?.prompt);
      expect(queuedX).toContain('queued X');
      expect(queuedX).not.toContain('queued Y');
      expect(JSON.stringify(model.doStreamCalls[3]?.prompt)).toContain('queued Y');
    } finally {
      releaseFirst();
      subscription.unsubscribe();
    }
  });
});
