import { describe, expect, it } from 'vitest';
import { EventEmitterPubSub } from '../../events/event-emitter';
import type { Event } from '../../events/types';
import { AGENT_STREAM_TOPIC, AgentStreamEventTypes } from '../streams/constants';
import { agentThreadStreamTopic } from '../thread-stream-topic';
import { withExecutionStreamProducer, writeProducedThreadParts } from './execution-stream-publisher';

// The writer is what puts a produced run's output on its thread. What it writes for a run-stream event is all a
// follower of that run gets, so a part it must not write is one no follower can recover from.
describe('writeProducedThreadParts', () => {
  const runId = 'run-1';
  const claim = {
    executionId: 'execution-1',
    generation: 2,
    threadStream: { streamId: 'stream-1', mode: 'produced' as const, threadId: 'thread-1', resourceId: 'user-1' },
  };

  /** The thread events the writer publishes for `event`. */
  async function written(event: Record<string, unknown>, state?: { closed: boolean }) {
    const bus = new EventEmitterPubSub();
    const events: any[] = [];
    await bus.subscribe(agentThreadStreamTopic('user-1', 'thread-1'), (published: Event) =>
      events.push(published.data),
    );
    await writeProducedThreadParts({ runId, claim, bus, state }, event as unknown as Omit<Event, 'id' | 'createdAt'>);
    await bus.flush();
    return events;
  }

  const toolResult = {
    type: AgentStreamEventTypes.CHUNK,
    runId,
    data: { type: 'tool-result', runId, payload: { toolCallId: 'call-1', toolName: 'lookup', result: 1 } },
  };

  it('writes a chunk as a stream part of the claim stream, named by its execution', async () => {
    expect(await written(toolResult)).toEqual([
      expect.objectContaining({
        type: 'stream-part',
        streamId: 'stream-1',
        sourceId: 'exec:execution-1',
        generation: 2,
      }),
    ]);
  });

  // A background task's result published after the run parked or ended is one plain drops once its stream closed.
  it('writes nothing for a chunk its producer marked as not for the thread', async () => {
    expect(await written({ ...toolResult, notForThread: true })).toEqual([]);
  });

  it('writes nothing more once a tripwire part closed the stream', async () => {
    const state = { closed: false };
    await written(
      { type: AgentStreamEventTypes.CHUNK, runId, data: { type: 'tripwire', payload: { reason: 'no' } } },
      state,
    );
    expect(state.closed).toBe(true);
    expect(await written(toolResult, state)).toEqual([]);
  });

  it('tells followers the run parked when the run-stream event says so, after a tripwire too', async () => {
    expect(await written({ type: AgentStreamEventTypes.SUSPENDED, runId, data: {} }, { closed: true })).toEqual([
      { type: 'run-suspended', runId, streamId: 'stream-1' },
    ]);
  });
});

// A step's run-stream events go through a transport its step guard fences; the thread part is written on the owner's
// own bus, so the producer skips it once the guard is lost, as the transport drops the event.
describe('withExecutionStreamProducer', () => {
  const runId = 'run-guarded';
  const claim = {
    executionId: 'execution-1',
    generation: 2,
    agentId: 'agent',
    threadStream: { streamId: 'stream-1', mode: 'produced' as const, threadId: 'thread-1', resourceId: 'user-1' },
  };

  /** The thread events a step publishing one chunk writes, its guard lost or not. */
  async function threadEventsOfStep(lost: boolean) {
    const bus = new EventEmitterPubSub();
    const events: any[] = [];
    await bus.subscribe(agentThreadStreamTopic('user-1', 'thread-1'), (published: Event) =>
      events.push(published.data),
    );
    // Only what the writer reads: the owner agent's bus, which is the thread's. Without a run bus of its own there is
    // no producer queue, and the step writes the thread part right before publishing the event.
    const mastra = {
      pubsub: bus,
      getAgentById: () => ({ getPubSub: () => bus, __getStreamBus: () => undefined }),
    };
    const step = withExecutionStreamProducer(bus, {
      runId,
      agentId: 'agent',
      mastra: mastra as never,
      claim,
      isLost: () => lost,
    });
    await step.publish(AGENT_STREAM_TOPIC(runId), {
      type: AgentStreamEventTypes.CHUNK,
      runId,
      data: { type: 'text-delta', runId, payload: { id: 'text', text: 'hi' } },
    });
    await bus.flush();
    return events.filter(event => event.type === 'stream-part');
  }

  it('writes the thread part of a step that holds its guard', async () => {
    expect(await threadEventsOfStep(false)).toHaveLength(1);
  });

  it('writes no thread part once the step lost its guard', async () => {
    expect(await threadEventsOfStep(true)).toEqual([]);
  });
});
