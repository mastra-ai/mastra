import { createStreamsTestSuite } from '@internal/pubsub-test-utils';
import { afterAll, beforeAll } from 'vitest';
import { createClient } from './client';
import { ValkeyStreamsPubSub } from './index';

const VALKEY_URL = process.env.VALKEY_URL ?? 'valkey://localhost:6381';

const admin = createClient({ url: VALKEY_URL });
beforeAll(() => admin.connect());
afterAll(() => admin.quit());

createStreamsTestSuite({
  name: 'ValkeyStreamsPubSub',
  url: VALKEY_URL,
  server: { image: 'valkey/valkey:9-alpine', binary: 'valkey-server' },
  create: ({ connectTimeoutMs, requestTimeoutMs, ...config }) =>
    new ValkeyStreamsPubSub({
      ...config,
      valkeyOptions: {
        requestTimeout: requestTimeoutMs,
        advancedConfiguration: connectTimeoutMs ? { connectionTimeout: connectTimeoutMs } : undefined,
      },
    }),
  command: args => admin.command(args),
  knownDifferences: ['close-leaves-group-after-outage'],
});
