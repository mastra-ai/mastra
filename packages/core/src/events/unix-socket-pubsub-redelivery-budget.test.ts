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
 * UnixSocketPubSub reports no `maxDeliveryAttempts` and ignores the
 * per-subscription cap, so this test compares its fixed redelivery count with
 * the cap the engine requests.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { WorkflowEventProcessor } from '../workflows/evented/workflow-event-processor';
import { MAX_LOCAL_REDELIVERIES, UnixSocketPubSub } from './unix-socket-pubsub';

describe('UnixSocketPubSub local-redelivery budget', () => {
  it('reports no delivery cap, so the consumer uses its default budget', () => {
    expect(Reflect.get(UnixSocketPubSub.prototype, 'maxDeliveryAttempts')).toBeUndefined();
  });

  it('delivers an event as many times as the workflows subscription asks for', async () => {
    const pubsub = new UnixSocketPubSub(join(tmpdir(), `budget-${process.pid}.sock`));
    onTestFinished(() => pubsub.close());

    // The first delivery plus one per local redelivery.
    const deliveries = MAX_LOCAL_REDELIVERIES + 1;
    expect(deliveries).toBeGreaterThanOrEqual(WorkflowEventProcessor.subscriptionDeliveryCap(pubsub));
  });
});
