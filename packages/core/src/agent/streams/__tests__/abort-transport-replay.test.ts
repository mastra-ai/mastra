/**
 * The abort listener reads the run's control topic from the start, so a
 * `signal-available` or `abort-request` published before it subscribed still
 * reaches it on a retaining transport, even behind `CachingPubSub` (whose
 * `subscribe()` otherwise defaults to live-only).
 */
import { describe, expect, it } from 'vitest';
import { InMemoryServerCache } from '../../../cache/inmemory';
import { CachingPubSub } from '../../../events/caching-pubsub';
import { PubSub } from '../../../events/pubsub';
import type { Event, EventCallback, SubscribeOptions } from '../../../events/types';
import { publishAbortRequest, publishSignalAvailable, subscribeToAbortRequests } from '../abort-transport';

/** Retains history and replays it unless `startFrom: 'latest'`, as Redis/Valkey Streams do. */
class RetainingPubSub extends PubSub {
  history = new Map<string, Event[]>();
  async publish(topic: string, event: Omit<Event, 'id' | 'createdAt'>) {
    const list = this.history.get(topic) ?? [];
    list.push({ ...event, id: String(list.length), createdAt: new Date() } as Event);
    this.history.set(topic, list);
  }
  async subscribe(topic: string, cb: EventCallback, options?: SubscribeOptions) {
    if (options?.startFrom === 'latest') return;
    for (const e of this.history.get(topic) ?? []) await cb(e, async () => {});
  }
  async unsubscribe() {}
  async flush() {}
}

describe('subscribeToAbortRequests on a retaining transport', () => {
  it('hears signal-available and abort-request published before it subscribed', async () => {
    const pubsub = new CachingPubSub(new RetainingPubSub(), new InMemoryServerCache());
    await publishSignalAvailable(pubsub, 'run-1', 'sig-1');
    await publishAbortRequest(pubsub, 'run-1');

    const signals: string[] = [];
    let aborts = 0;
    await subscribeToAbortRequests(
      pubsub,
      'run-1',
      () => void aborts++,
      id => void signals.push(id),
    );

    expect(signals).toEqual(['sig-1']);
    expect(aborts).toBe(1);
  });
});
