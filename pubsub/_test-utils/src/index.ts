import { describe } from 'vitest';
import type { StreamsFixture } from './context';
import { defineDeliveryTests } from './delivery';
import { defineLeaseTests } from './lease';
import { defineLocalTests } from './local';
import { definePublishTests } from './publish';
import { defineRedeliveryTests } from './redelivery';
import { defineRetentionTests } from './retention';
import { defineSubscribeTests } from './subscribe';

export type { StreamsConfig, StreamsFixture, StreamsPubSub } from './context';
export { StreamsProxy, dropFirstWrite, hold } from './proxy';

/**
 * The delivery behavior `RedisStreamsPubSub` and `ValkeyStreamsPubSub` share,
 * against a real server. Fix a bug in one of them with a case here, and the
 * other fails until the fix is ported.
 *
 * The comments name the column of the pubsub compatibility table a group stands for.
 */
export function createStreamsTestSuite(fixture: StreamsFixture) {
  describe(fixture.name, () => {
    // Column "Evented runs on several processes"
    definePublishTests(fixture);
    defineDeliveryTests(fixture);
    defineRedeliveryTests(fixture);
    defineLocalTests(fixture);
    defineRetentionTests(fixture);
    defineSubscribeTests(fixture);
    // Column "Leases"
    defineLeaseTests(fixture);
  });
}
