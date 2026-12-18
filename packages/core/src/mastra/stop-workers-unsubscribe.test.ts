import { describe, expect, it } from 'vitest';
import type { PubSub as PubSubType } from '../events/pubsub';
import { PubSub } from '../events/pubsub';
import type { Event, EventCallback, SubscribeOptions } from '../events/types';
import { Mastra } from './index';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

/**
 * Unsubscribe parks until released, so the test can see how many unsubscribes
 * stopWorkers() has started before any of them settles. A sequential loop would
 * still be sitting on the first one.
 */
class ParkingPubSub extends PubSub implements PubSubType {
  readonly unsubscribed: string[] = [];
  readonly release = deferred<void>();

  async publish(): Promise<void> {}
  async subscribe(_topic: string, _cb: EventCallback, _options?: SubscribeOptions): Promise<void> {}
  async unsubscribe(topic: string, _cb: EventCallback): Promise<void> {
    this.unsubscribed.push(topic);
    await this.release.promise;
  }
  async flush(): Promise<void> {}
}

/** Tracks which topics still have a listener, and fails the first unsubscribe of one topic. */
class FailingOncePubSub extends PubSub implements PubSubType {
  readonly listening = new Set<string>();
  #failures = 1;

  constructor(private readonly failingTopic: string) {
    super();
  }

  async publish(): Promise<void> {}
  async subscribe(topic: string, _cb: EventCallback, _options?: SubscribeOptions): Promise<void> {
    this.listening.add(topic);
  }
  async unsubscribe(topic: string, _cb: EventCallback): Promise<void> {
    if (topic === this.failingTopic && this.#failures-- > 0) throw new Error('unsubscribe failed');
    this.listening.delete(topic);
  }
  async flush(): Promise<void> {}
}

/** Parks the subscribe of one topic and the unsubscribe of another until the test releases them. */
class GatedPubSub extends PubSub implements PubSubType {
  readonly listening = new Set<string>();
  readonly subscribeGate = deferred<void>();
  readonly unsubscribeGate = deferred<void>();
  readonly subscribing = deferred<void>();
  readonly unsubscribing = deferred<void>();

  constructor(
    private readonly slowSubscribeTopic: string,
    private readonly slowUnsubscribeTopic: string,
  ) {
    super();
  }

  async publish(): Promise<void> {}
  async subscribe(topic: string, _cb: EventCallback, _options?: SubscribeOptions): Promise<void> {
    if (topic === this.slowSubscribeTopic) {
      this.subscribing.resolve();
      await this.subscribeGate.promise;
    }
    this.listening.add(topic);
  }
  async unsubscribe(topic: string, _cb: EventCallback): Promise<void> {
    if (topic === this.slowUnsubscribeTopic) {
      this.unsubscribing.resolve();
      await this.unsubscribeGate.promise;
    }
    this.listening.delete(topic);
  }
  async flush(): Promise<void> {}
}

describe('Mastra.stopWorkers() user event unsubscribe', () => {
  // A listener that startWorkers() registers while stopWorkers() is waiting on
  // its unsubscribes was never part of that batch. It stays subscribed, so it
  // must stay registered for the next stopWorkers().
  it('keeps a listener that startWorkers() registered while the unsubscribes were running', async () => {
    const pubsub = new GatedPubSub('topic-b', 'topic-a');
    const mastra = new Mastra({
      logger: false,
      workers: false,
      pubsub,
      events: {
        'topic-a': (_event: Event) => {},
        'topic-b': (_event: Event) => {},
      },
    });

    const started = mastra.startWorkers();
    await pubsub.subscribing.promise;
    const stopped = mastra.stopWorkers();
    await pubsub.unsubscribing.promise;
    pubsub.subscribeGate.resolve();
    await started;
    pubsub.unsubscribeGate.resolve();
    await stopped;
    expect([...pubsub.listening]).toEqual(['topic-b']);

    await mastra.stopWorkers();
    expect([...pubsub.listening]).toEqual([]);
  });

  // The unsubscribes run concurrently, so one that fails no longer stops the
  // others. A listener that did unsubscribe must be subscribed again by the
  // next startWorkers(), and the one that failed must be retried by the next stop.
  it('restores the listeners that unsubscribed when another unsubscribe failed', async () => {
    const pubsub = new FailingOncePubSub('topic-a');
    const mastra = new Mastra({
      logger: false,
      workers: false,
      pubsub,
      events: {
        'topic-a': (_event: Event) => {},
        'topic-b': (_event: Event) => {},
      },
    });
    await mastra.startWorkers();
    expect([...pubsub.listening].sort()).toEqual(['topic-a', 'topic-b']);

    await expect(mastra.stopWorkers()).rejects.toThrow('unsubscribe failed');
    expect([...pubsub.listening]).toEqual(['topic-a']);

    await mastra.startWorkers();
    expect([...pubsub.listening].sort()).toEqual(['topic-a', 'topic-b']);

    await mastra.stopWorkers();
    expect([...pubsub.listening]).toEqual([]);
  });

  it('unsubscribes every user event listener concurrently, not one at a time', async () => {
    const pubsub = new ParkingPubSub();
    // workers: false keeps the test to the user-listener subscriptions alone.
    const mastra = new Mastra({
      logger: false,
      workers: false,
      pubsub,
      events: {
        'topic-a': (_event: Event) => {},
        'topic-b': (_event: Event) => {},
      },
    });
    await mastra.startWorkers();

    const stopped = mastra.stopWorkers();
    // One turn of the microtask queue is enough for a concurrent loop to reach
    // every unsubscribe; a sequential loop would still be parked on the first.
    await new Promise(resolve => setTimeout(resolve, 0));

    expect([...pubsub.unsubscribed].sort()).toEqual(['topic-a', 'topic-b']);

    pubsub.release.resolve();
    await stopped;
  });
});
