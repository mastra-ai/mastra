import { describe } from 'vitest';
import type { StreamsFixture } from './context';
import { defineDeliveryTests } from './delivery';
import { defineLeaseTests } from './lease';
import { defineLocalTests } from './local';
import { definePublishTests } from './publish';
import { defineRedeliveryTests } from './redelivery';
import { defineRetentionTests } from './retention';
import { defineSubscribeTests } from './subscribe';

export type { KnownDifference, StreamsConfig, StreamsFixture, StreamsPubSub } from './context';
export { StreamsProxy, dropFirstWrite, hold } from './proxy';

/**
 * The delivery behavior `RedisStreamsPubSub` and `ValkeyStreamsPubSub` share,
 * against a real server. Fix a bug in one of them with a case here, and the
 * other fails until the fix is ported.
 */
export function createStreamsTestSuite(fixture: StreamsFixture) {
  describe(fixture.name, () => {
    definePublishTests(fixture);
    defineDeliveryTests(fixture);
    defineRedeliveryTests(fixture);
    defineLocalTests(fixture);
    defineRetentionTests(fixture);
    defineSubscribeTests(fixture);
    defineLeaseTests(fixture);
  });
}
