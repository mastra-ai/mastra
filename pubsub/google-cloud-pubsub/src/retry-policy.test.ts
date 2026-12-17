import { PubSub as PubSubClient } from '@google-cloud/pubsub';
import { afterEach, describe, expect, it } from 'vitest';
import { GoogleCloudPubSub } from './index';

// Requires the Pub/Sub emulator on localhost:8085 (see group.test.ts).
const EMULATOR_HOST = process.env.PUBSUB_EMULATOR_HOST ?? 'localhost:8085';
const PROJECT_ID = 'pubsub-test';

let topicCounter = 0;
const uniqueTopic = () => `test-retry-${Date.now()}-${topicCounter++}`;

describe('GoogleCloudPubSub redelivery backoff', { concurrent: false }, () => {
  const instances: GoogleCloudPubSub[] = [];

  afterEach(async () => {
    for (const ps of instances.splice(0)) {
      for (const sub of Object.values(ps['activeSubscriptions'])) await sub.close().catch(() => {});
    }
  });

  // Without a retry policy Pub/Sub redelivers a nacked message at once, so a
  // short storage outage spends every delivery attempt within milliseconds. The
  // emulator stores the policy but redelivers immediately regardless, so this
  // checks the subscription the service holds rather than the redelivery timing.
  it.each([
    ['grouped', 'workers'],
    ['fan-out', undefined],
  ])('creates %s subscriptions that back off from 1s to 30s between redeliveries', async (_kind, group) => {
    const pubsub = new GoogleCloudPubSub({ projectId: PROJECT_ID, apiEndpoint: EMULATOR_HOST });
    instances.push(pubsub);
    const topic = uniqueTopic();
    await pubsub.subscribe(topic, () => {}, { group });

    const raw = new PubSubClient({ projectId: PROJECT_ID, apiEndpoint: EMULATOR_HOST });
    try {
      const [metadata] = await raw.subscription(pubsub.getSubscriptionName(topic, group)).getMetadata();
      expect(metadata.retryPolicy).toMatchObject({
        minimumBackoff: { seconds: '1' },
        maximumBackoff: { seconds: '30' },
      });
    } finally {
      await raw.close();
    }
  });
});
