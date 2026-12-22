/**
 * A held `finish` is published only on release, and the run stays claimed (no `onEnd`)
 * until then, so a run reusing the id can't clear the topic underneath it.
 */
import { describe, expect, it, vi } from 'vitest';
import { InMemoryServerCache } from '../../../cache/inmemory';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { Event } from '../../../events/types';
import { MastraModelOutput } from '../../../stream/base/output';
import { MessageList } from '../../message-list';
import { AGENT_STREAM_TOPIC, AgentStreamEventTypes } from '../constants';
import { createAgentStreamPublisher } from '../publisher';
import { readAgentRunRecord } from '../run-records';

const finishChunk = (runId: string) =>
  ({ type: 'finish', runId, from: 'AGENT', payload: { stepResult: { reason: 'stop' }, output: {} } }) as any;

describe('agent stream publisher held finish', () => {
  it.each([
    ['finish', undefined, AgentStreamEventTypes.FINISH],
    ['error', new Error('save failed'), AgentStreamEventTypes.ERROR],
  ] as const)('publishes the held terminal as %s on release, then ends the run', async (_label, error, expected) => {
    const pubsub = new EventEmitterPubSub();
    const cache = new InMemoryServerCache();
    const runId = `held-${expected}`;
    const events: Event[] = [];
    await pubsub.subscribe(AGENT_STREAM_TOPIC(runId), event => void events.push(event));
    let ended = 0;
    const publisher = createAgentStreamPublisher({
      pubsub,
      runId,
      cleanupTimeoutMs: 60_000,
      onEnd: () => void ended++,
      record: { cache, agentId: 'agent' },
    });
    publisher.holdFinish();
    publisher.publish(finishChunk(runId));
    await publisher.close();
    await pubsub.flush();

    expect(events.map(e => e.type)).not.toContain(AgentStreamEventTypes.FINISH);
    expect(events.map(e => e.type)).not.toContain(AgentStreamEventTypes.ERROR);
    expect(ended).toBe(0);
    expect(await readAgentRunRecord(cache, 'agent', runId)).toMatchObject({ status: 'finished' });

    publisher.releaseFinish(error);
    await publisher.close();
    await new Promise(resolve => setTimeout(resolve, 0));
    await pubsub.flush();
    expect(events.map(e => e.type).at(-1)).toBe(expected);
    expect(ended).toBe(1);
    await pubsub.close();
  });

  it('publishes a held finish and ends the run once when the run was aborted before the loop ended', async () => {
    const pubsub = new EventEmitterPubSub();
    const runId = 'held-aborted';
    const events: Event[] = [];
    await pubsub.subscribe(AGENT_STREAM_TOPIC(runId), event => void events.push(event));
    let ended = 0;
    const publisher = createAgentStreamPublisher({
      pubsub,
      runId,
      cleanupTimeoutMs: 60_000,
      onEnd: () => void ended++,
    });
    publisher.holdFinish();
    publisher.publish(finishChunk(runId));
    publisher.abort(new Error('stopped'));
    await publisher.close();
    await new Promise(resolve => setTimeout(resolve, 0));
    await pubsub.flush();

    expect(events.filter(e => e.type === AgentStreamEventTypes.FINISH)).toHaveLength(1);
    expect(ended).toBe(1);
    // The output's later settle is a no-op.
    publisher.releaseFinish();
    await pubsub.flush();
    expect(events.filter(e => e.type === AgentStreamEventTypes.FINISH)).toHaveLength(1);
    expect(ended).toBe(1);
    await pubsub.close();
  });

  it.each([
    ['is cancelled by its consumer', 'cancel'],
    ['fails', 'error'],
  ] as const)(
    'publishes error and ends the run once when the output %s before reaching the held finish',
    async (_label, how) => {
      const pubsub = new EventEmitterPubSub();
      const runId = `held-output-${how}`;
      const events: Event[] = [];
      await pubsub.subscribe(AGENT_STREAM_TOPIC(runId), event => void events.push(event));
      let ended = 0;
      const publisher = createAgentStreamPublisher({
        pubsub,
        runId,
        cleanupTimeoutMs: 60_000,
        onEnd: () => void ended++,
      });
      publisher.holdFinish();
      // The loop already produced `finish` and ended; the output has not reached it.
      publisher.publish(finishChunk(runId));
      await publisher.close();

      let source!: ReadableStreamDefaultController<any>;
      const output = new MastraModelOutput({
        model: { modelId: 'test-model', provider: 'test', version: 'v3' },
        stream: new ReadableStream({ start: controller => void (source = controller) }),
        messageList: new MessageList({ threadId: 'test-thread' }),
        messageId: 'msg-1',
        options: { runId },
        onFinishSettled: error => publisher.releaseFinish(error),
      });
      source.enqueue({ type: 'text-delta', runId, from: 'AGENT', payload: { id: 't', text: 'hi' } });
      const reader = output._getBaseStream().getReader();
      await reader.read();
      if (how === 'cancel') await reader.cancel(new Error('consumer left'));
      else {
        source.error(new Error('source failed'));
        await reader.read().catch(() => {});
      }

      await vi.waitFor(() => expect(ended).toBe(1));
      await pubsub.flush();
      const types = events.map(e => e.type);
      expect(types).not.toContain(AgentStreamEventTypes.FINISH);
      expect(types.at(-1)).toBe(AgentStreamEventTypes.ERROR);
      await pubsub.close();
    },
  );
});
