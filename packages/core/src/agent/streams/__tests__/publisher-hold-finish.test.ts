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

/** A promise that resolves when its `open` is called. */
const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>(resolve => (open = resolve));
  return { opened, open };
};

/** Holds every terminal publish (`finish` / `error`) on the run's topic until `terminal.open()`. */
class GatedPubSub extends EventEmitterPubSub {
  readonly terminal = gate();
  terminalPublished = false;
  override async publish(topic: string, event: any, options?: any): Promise<void> {
    if (event.type === AgentStreamEventTypes.FINISH || event.type === AgentStreamEventTypes.ERROR) {
      await this.terminal.opened;
      await super.publish(topic, event, options);
      this.terminalPublished = true;
      return;
    }
    return super.publish(topic, event, options);
  }
}

/** Holds the `finished` run-record write until `finishedWrite.open()`. */
class GatedCache extends InMemoryServerCache {
  readonly finishedWrite = gate();
  override async set(key: string, value: unknown, ttlMs?: number): Promise<void> {
    if ((value as { status?: string })?.status === 'finished') await this.finishedWrite.opened;
    return super.set(key, value, ttlMs);
  }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 5));

describe('agent stream publisher held finish', () => {
  describe('ends the run once, only after its terminal is published, in every ordering', () => {
    type Ordering = 'release before end' | 'release during end' | 'release after end' | 'abort';
    const orderings: Array<[Ordering, Error | undefined, string]> = [
      ['release before end', undefined, AgentStreamEventTypes.FINISH],
      ['release before end', new Error('save failed'), AgentStreamEventTypes.ERROR],
      ['release during end', undefined, AgentStreamEventTypes.FINISH],
      ['release during end', new Error('save failed'), AgentStreamEventTypes.ERROR],
      ['release after end', undefined, AgentStreamEventTypes.FINISH],
      ['release after end', new Error('save failed'), AgentStreamEventTypes.ERROR],
      ['abort', undefined, AgentStreamEventTypes.FINISH],
    ];

    it.each(orderings)('%s (%s)', async (ordering, error, expected) => {
      const pubsub = new GatedPubSub();
      const cache = new GatedCache();
      const runId = `ordering-${ordering}-${expected}`.replace(/ /g, '-');
      const events: Event[] = [];
      await pubsub.subscribe(AGENT_STREAM_TOPIC(runId), event => void events.push(event));
      let ended = 0;
      let endedBeforeTerminal = false;
      const publisher = createAgentStreamPublisher({
        pubsub,
        runId,
        cleanupTimeoutMs: 60_000,
        onEnd: () => {
          ended++;
          if (!pubsub.terminalPublished) endedBeforeTerminal = true;
        },
        record: { cache, agentId: 'agent' },
      });
      publisher.holdFinish();
      publisher.publish(finishChunk(runId));

      let closing: Promise<void>;
      if (ordering === 'release before end') {
        publisher.releaseFinish(error);
        closing = publisher.close();
        cache.finishedWrite.open();
      } else if (ordering === 'release during end') {
        closing = publisher.close();
        await tick(); // close() is waiting on the `finished` record write
        publisher.releaseFinish(error);
        cache.finishedWrite.open();
      } else if (ordering === 'release after end') {
        cache.finishedWrite.open();
        closing = publisher.close();
        await closing;
        publisher.releaseFinish(error);
      } else {
        publisher.abort(new Error('stopped'));
        closing = publisher.close();
        cache.finishedWrite.open();
      }

      await tick();
      expect(ended).toBe(0);
      pubsub.terminal.open();
      await closing;
      await vi.waitFor(() => expect(ended).toBe(1));
      // A late or repeated release changes nothing.
      publisher.releaseFinish();
      await tick();
      await pubsub.flush();

      expect(endedBeforeTerminal).toBe(false);
      expect(ended).toBe(1);
      const terminals = events.filter(
        e => e.type === AgentStreamEventTypes.FINISH || e.type === AgentStreamEventTypes.ERROR,
      );
      expect(terminals.map(e => e.type)).toEqual([expected]);
      expect(await readAgentRunRecord(cache, 'agent', runId)).toMatchObject({ status: 'finished' });
      await pubsub.close();
    });
  });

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

  it.each(['release after end', 'release before end'] as const)(
    'still schedules cleanup, without an unhandled rejection, when onEnd throws (%s)',
    async ordering => {
      const pubsub = new EventEmitterPubSub();
      const runId = `onend-throws-${ordering.replace(/ /g, '-')}`;
      const clearTopic = vi.spyOn(pubsub, 'clearTopic');
      const warn = vi.fn();
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        const publisher = createAgentStreamPublisher({
          pubsub,
          runId,
          cleanupTimeoutMs: 1,
          logger: { warn } as any,
          onEnd: () => {
            throw new Error('onEnd failed');
          },
        });
        publisher.holdFinish();
        publisher.publish(finishChunk(runId));
        if (ordering === 'release before end') publisher.releaseFinish();
        await publisher.close().catch(error => unhandled(error));
        if (ordering === 'release after end') publisher.releaseFinish();

        await vi.waitFor(() => expect(clearTopic).toHaveBeenCalledWith(AGENT_STREAM_TOPIC(runId)));
        await tick();
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('failed to end the run'),
          expect.objectContaining({ error: expect.objectContaining({ message: 'onEnd failed' }) }),
        );
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
        await pubsub.close();
      }
    },
  );

  it('logs a held terminal that fails to publish, and still ends the run', async () => {
    const pubsub = new EventEmitterPubSub();
    const runId = 'terminal-publish-fails';
    const publish = pubsub.publish.bind(pubsub);
    vi.spyOn(pubsub, 'publish').mockImplementation(async (topic, event, options) => {
      if (event.type === AgentStreamEventTypes.FINISH) throw new Error('bus down');
      return publish(topic, event, options);
    });
    const warn = vi.fn();
    let ended = 0;
    const publisher = createAgentStreamPublisher({
      pubsub,
      runId,
      cleanupTimeoutMs: 60_000,
      logger: { warn } as any,
      onEnd: () => void ended++,
    });
    publisher.holdFinish();
    publisher.publish(finishChunk(runId));
    await publisher.close();
    publisher.releaseFinish();

    await vi.waitFor(() => expect(ended).toBe(1));
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('failed to publish the held terminal event'),
      expect.objectContaining({ error: expect.objectContaining({ message: 'bus down' }) }),
    );
    await pubsub.close();
  });
});
