import { describe, expect, it } from 'vitest';
import { InMemoryServerCache } from '../../../cache/inmemory';
import { CachingPubSub } from '../../../events/caching-pubsub';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { PubSub } from '../../../events/pubsub';
import { AGENT_STREAM_TOPIC } from '../constants';
import { DefaultAgentExecutionEngine } from '../execution-engine';

function historyPubSub(indices: Array<number | undefined>): PubSub {
  return {
    getHistory: async () => indices.map((index, i) => ({ id: `e${i}`, type: 'chunk', data: {}, index })),
  } as unknown as PubSub;
}

describe('getPubsubOffset', () => {
  const engine = new DefaultAgentExecutionEngine('agent');

  it('starts past the newest frame when the log has a gap in its indices', async () => {
    expect(await engine.getPubsubOffset(historyPubSub([0, 1, 3]), 'run')).toBe(4);
  });

  it('starts past the newest frame of a contiguous log', async () => {
    expect(await engine.getPubsubOffset(historyPubSub([0, 1, 2]), 'run')).toBe(3);
  });

  it('starts at the live tail when no frame is numbered', async () => {
    expect(await engine.getPubsubOffset(historyPubSub([undefined, undefined]), 'run')).toBe('latest');
    expect(await engine.getPubsubOffset(historyPubSub([]), 'run')).toBe('latest');
  });

  it('starts past the prior segment of a real epoch-seeded cached log', async () => {
    const pubsub = new CachingPubSub(new EventEmitterPubSub(), new InMemoryServerCache());
    const runId = 'run-1';
    for (let i = 0; i < 3; i++) {
      await pubsub.publish(AGENT_STREAM_TOPIC(runId), { type: 'chunk', runId, data: { i } });
    }
    const history = await pubsub.getHistory(AGENT_STREAM_TOPIC(runId));
    const newest = history.at(-1)!.index!;
    expect(newest).toBeGreaterThan(history.length);

    const offset = await engine.getPubsubOffset(pubsub, runId);
    expect(offset).toBe(newest + 1);
    expect(await pubsub.getHistory(AGENT_STREAM_TOPIC(runId), offset as number)).toEqual([]);
  });
});
