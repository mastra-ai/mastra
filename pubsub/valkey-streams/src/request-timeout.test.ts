import { randomUUID } from 'node:crypto';
import { hold, StreamsProxy } from '@internal/pubsub-test-utils';
import { TimeoutError } from '@valkey/valkey-glide';
import { expect, it } from 'vitest';
import { createClient } from './client';
import { ValkeyStreamsPubSub } from './index';

const VALKEY_URL = process.env.VALKEY_URL ?? 'valkey://localhost:6381';

// GLIDE gives up on a reply after `requestTimeout`, but a busy server still runs
// the command. A caller who sets a short one gets the timeout as the result, and
// the write must not be sent a second time.
it('rejects with the timeout and does not resend when the caller set a short request timeout', async () => {
  const proxy = await StreamsProxy.start(VALKEY_URL);
  const keyPrefix = `request-timeout-${randomUUID()}`;
  const pubsub = new ValkeyStreamsPubSub({ url: proxy.url, keyPrefix, valkeyOptions: { requestTimeout: 250 } });
  const admin = createClient({ url: VALKEY_URL });
  try {
    await pubsub.publish('topic', { type: 'test', runId: 'before-stall', data: {} });
    const stall = hold(proxy, () => true);
    const error = await pubsub.publish('topic', { type: 'test', runId: 'during-stall', data: {} }).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(TimeoutError);
    // Only this caller gave up, so another client may still get a lease.
    expect(pubsub.isUnavailableToAll(error)).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 1_000));
    stall.release();
    await new Promise(resolve => setTimeout(resolve, 500));

    const entries = await admin.xRange(`${keyPrefix}:topic`, '-', '+');
    expect(entries.map(entry => JSON.parse(entry.message.event!).runId)).toEqual(['before-stall', 'during-stall']);
  } finally {
    await pubsub.close();
    await admin.quit();
    await proxy.close();
  }
});
