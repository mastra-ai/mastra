import { createStreamsTestSuite } from '@internal/pubsub-test-utils';
import { createClient } from 'redis';
import { afterAll, beforeAll } from 'vitest';
import { REDIS_URL } from '../test-fixtures/harness';
import { RedisStreamsPubSub } from './index';

const admin = createClient({ url: REDIS_URL });
beforeAll(async () => {
  await admin.connect();
});
afterAll(() => admin.destroy());

createStreamsTestSuite({
  name: 'RedisStreamsPubSub',
  url: REDIS_URL,
  server: { image: 'redis:8-alpine', binary: 'redis-server' },
  create: ({ connectTimeoutMs, requestTimeoutMs, ...config }) =>
    new RedisStreamsPubSub({
      ...config,
      redisOptions: {
        socket: connectTimeoutMs ? { connectTimeout: connectTimeoutMs } : undefined,
        commandOptions: requestTimeoutMs ? { timeout: requestTimeoutMs } : undefined,
      },
    }),
  command: args => admin.sendCommand(args),
  knownDifferences: ['trim-deletes-later-entries', 'close-waits-out-outage'],
});
