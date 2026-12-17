/**
 * Invariant: the UnixSocketPubSub local-redelivery budget must cover every
 * delivery the workflow engine asks its subscription for.
 *
 * The two constants live in different layers (transport vs. workflow engine)
 * because the transport must not depend on the workflow engine. But they share
 * a hard ordering contract — if the transport stops redelivering before the
 * consumer exhausts its budget and the retries of publishing `workflow.fail`,
 * the consumer never publishes the terminal failure, leaving the run silently
 * hung.
 *
 * UnixSocketPubSub reports no `maxDeliveryAttempts`, so the consumer uses its
 * default budget, and the engine asks no per-subscription cap of it. This test
 * reads the engine's constants via reflection so changing either side surfaces
 * as a test failure rather than a runtime hang.
 */
import { describe, expect, it } from 'vitest';
import { WorkflowEventProcessor } from '../workflows/evented/workflow-event-processor';
import { MAX_LOCAL_REDELIVERIES, UnixSocketPubSub } from './unix-socket-pubsub';

describe('UnixSocketPubSub local-redelivery budget', () => {
  it('reports no delivery cap, so the consumer uses its default budget', () => {
    expect(Reflect.get(UnixSocketPubSub.prototype, 'maxDeliveryAttempts')).toBeUndefined();
  });

  it('delivers an event through the default budget and every retry of publishing workflow.fail', () => {
    // Both are `private static readonly` on the consumer. Reflection access is
    // intentional: the goal is to pin the cross-layer ordering, not to expose
    // the consumer constants publicly.
    const { DEFAULT_MAX_DELIVERY_ATTEMPTS, MAX_FAIL_PUBLISH_ATTEMPTS } = WorkflowEventProcessor as unknown as {
      DEFAULT_MAX_DELIVERY_ATTEMPTS: number;
      MAX_FAIL_PUBLISH_ATTEMPTS: number;
    };
    expect(DEFAULT_MAX_DELIVERY_ATTEMPTS).toBeGreaterThan(0);
    expect(MAX_FAIL_PUBLISH_ATTEMPTS).toBeGreaterThan(0);

    // The first delivery plus one per local redelivery.
    const deliveries = MAX_LOCAL_REDELIVERIES + 1;
    expect(deliveries).toBeGreaterThanOrEqual(DEFAULT_MAX_DELIVERY_ATTEMPTS + MAX_FAIL_PUBLISH_ATTEMPTS - 1);
  });
});
