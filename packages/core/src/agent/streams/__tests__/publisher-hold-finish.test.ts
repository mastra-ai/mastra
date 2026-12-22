/**
 * A held `finish` is published only on release, and the run stays claimed (no `onEnd`)
 * until then, so a run reusing the id can't clear the topic underneath it.
 */
import { describe, expect, it } from 'vitest';
import { InMemoryServerCache } from '../../../cache/inmemory';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { Event } from '../../../events/types';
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
});
