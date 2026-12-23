import { describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { createDurableAgentStream, emitChunkEvent, emitErrorEvent } from '../stream-adapter';
import type { DurableStreamAdapterResult } from '../stream-adapter';

type SubscribeBranch = 'replay' | 'latest' | 'offset';

/**
 * A real EventEmitterPubSub whose selected subscription call rejects after
 * registering its listener, so frames published before the failure still
 * reach the adapter. Each branch mirrors one selector the adapter uses:
 * omitted offset -> subscribeWithReplay, latest/unsupported -> subscribe,
 * numeric offset -> subscribeFromOffset.
 */
function createFailingSubscribePubSub(branch: SubscribeBranch) {
  let failSubscribe!: () => void;
  const subscribeFailure = new Promise<void>(resolve => (failSubscribe = resolve));
  // One instance per harness, handed to callers so they can assert the callback
  // and the stream see this exact error rather than a look-alike.
  const subscribeError = new Error('subscribe failed');
  class FailingSubscribePubSub extends EventEmitterPubSub {
    override get supportsOffsets(): boolean {
      return branch === 'offset';
    }
    override async subscribeWithReplay(...args: Parameters<EventEmitterPubSub['subscribeWithReplay']>) {
      await super.subscribeWithReplay(...args);
      if (branch === 'replay') {
        await subscribeFailure;
        throw subscribeError;
      }
    }
    override async subscribe(...args: Parameters<EventEmitterPubSub['subscribe']>) {
      await super.subscribe(...args);
      if (branch === 'latest') {
        await subscribeFailure;
        throw subscribeError;
      }
    }
    override async subscribeFromOffset(...args: Parameters<EventEmitterPubSub['subscribeFromOffset']>) {
      await super.subscribeFromOffset(...args);
      if (branch === 'offset') {
        await subscribeFailure;
        throw subscribeError;
      }
    }
  }
  return { pubsub: new FailingSubscribePubSub(), failSubscribe, subscribeError };
}

describe('durable stream adapter rejection', () => {
  it('delivers chunks queued before a rejecting error to a reader that arrives late', async () => {
    const pubsub = new EventEmitterPubSub();
    const runId = 'late-reject-run';

    const { output, ready, waitForEventDelivery } = createDurableAgentStream({
      pubsub,
      runId,
      messageId: `msg-${runId}`,
      model: { modelId: 'test', provider: 'test', version: 'v3' },
    }) as DurableStreamAdapterResult<any>;
    await ready;

    await emitChunkEvent(pubsub, runId, { type: 'start', runId, from: 'AGENT', payload: {} } as any);
    await emitChunkEvent(pubsub, runId, {
      type: 'step-start',
      runId,
      from: 'AGENT',
      payload: { messageId: `msg-${runId}`, request: {}, warnings: [] },
    } as any);
    await emitChunkEvent(pubsub, runId, {
      type: 'tool-call',
      runId,
      from: 'AGENT',
      payload: { toolCallId: 'call-1', toolName: 'step', args: {} },
    } as any);
    await emitErrorEvent(pubsub, runId, new Error('late failure'), undefined, 'reject');
    await waitForEventDelivery();

    const types: string[] = [];
    let error: unknown;
    try {
      for await (const chunk of output.fullStream) types.push(chunk.type);
    } catch (e) {
      error = e;
    }

    expect(types).toEqual(['start', 'step-start', 'tool-call']);
    expect((error as Error)?.message).toBe('late failure');
    await pubsub.close();
  });

  it('delivers chunks queued before a failed subscription to a reader that arrives late', async () => {
    // Replay transports can deliver events before their subscribe call settles,
    // so the subscription can still reject after chunks were queued.
    let failSubscribe!: () => void;
    const subscribeFailure = new Promise<void>(resolve => (failSubscribe = resolve));
    class FailingReplayPubSub extends EventEmitterPubSub {
      override async subscribeWithReplay(...args: Parameters<EventEmitterPubSub['subscribeWithReplay']>) {
        await super.subscribeWithReplay(...args);
        await subscribeFailure;
        throw new Error('subscribe failed');
      }
    }
    const pubsub = new FailingReplayPubSub();
    const runId = 'late-subscribe-failure-run';

    const { output, ready, waitForEventDelivery } = createDurableAgentStream({
      pubsub,
      runId,
      messageId: `msg-${runId}`,
      model: { modelId: 'test', provider: 'test', version: 'v3' },
    }) as DurableStreamAdapterResult<any>;

    await emitChunkEvent(pubsub, runId, { type: 'start', runId, from: 'AGENT', payload: {} } as any);
    await emitChunkEvent(pubsub, runId, {
      type: 'step-start',
      runId,
      from: 'AGENT',
      payload: { messageId: `msg-${runId}`, request: {}, warnings: [] },
    } as any);
    await waitForEventDelivery();
    failSubscribe();
    await expect(ready).rejects.toThrow('subscribe failed');

    const types: string[] = [];
    let error: unknown;
    try {
      for await (const chunk of output.fullStream) types.push(chunk.type);
    } catch (e) {
      error = e;
    }

    expect(types).toEqual(['start', 'step-start']);
    expect((error as Error)?.message).toBe('subscribe failed');
    await pubsub.close();
  });

  it.each([
    ['omitted offset (subscribeWithReplay)', 'replay', undefined],
    ['latest offset (subscribe)', 'latest', 'latest'],
    ['numeric offset (subscribeFromOffset)', 'offset', 3],
  ] as const)(
    'invokes onError once and no finish/abort when the %s subscription fails',
    async (_label, branch, offset) => {
      const { pubsub, failSubscribe, subscribeError } = createFailingSubscribePubSub(branch);
      const runId = `failed-subscribe-${branch}`;
      const onError = vi.fn();
      const onFinish = vi.fn();
      const onAbort = vi.fn();

      const { output, ready, waitForEventDelivery } = createDurableAgentStream({
        pubsub,
        runId,
        messageId: `msg-${runId}`,
        model: { modelId: 'test', provider: 'test', version: 'v3' },
        offset,
        onError,
        onFinish,
        onAbort,
      }) as DurableStreamAdapterResult<any>;

      await emitChunkEvent(pubsub, runId, { type: 'start', runId, from: 'AGENT', payload: {} } as any);
      await emitChunkEvent(pubsub, runId, {
        type: 'step-start',
        runId,
        from: 'AGENT',
        payload: { messageId: `msg-${runId}`, request: {}, warnings: [] },
      } as any);
      await waitForEventDelivery();

      failSubscribe();
      await expect(ready).rejects.toThrow('subscribe failed');

      const types: string[] = [];
      let error: unknown;
      try {
        for await (const chunk of output.fullStream) types.push(chunk.type);
      } catch (e) {
        error = e;
      }

      // Queued chunks are still delivered, then the original subscription error.
      expect(types).toEqual(['start', 'step-start']);
      expect(error).toBe(subscribeError);
      // The failure is a terminal error only: onError once, no finish/abort.
      expect(onError).toHaveBeenCalledTimes(1);
      expect((onError.mock.calls[0]![0] as { error: Error }).error).toBe(subscribeError);
      expect(onFinish).not.toHaveBeenCalled();
      expect(onAbort).not.toHaveBeenCalled();
      await pubsub.close();
    },
  );

  it.each([
    [
      'throws synchronously',
      () => {
        throw new Error('callback failed');
      },
    ],
    ['returns a rejected promise', () => Promise.reject(new Error('callback failed'))],
  ] as const)('keeps the subscription error when onError %s', async (_label, onErrorImpl) => {
    const { pubsub, failSubscribe, subscribeError } = createFailingSubscribePubSub('replay');
    const runId = 'failed-subscribe-callback-containment';
    const logger = { error: vi.fn(), warn: vi.fn() };

    const { output, ready, waitForEventDelivery } = createDurableAgentStream({
      pubsub,
      runId,
      messageId: `msg-${runId}`,
      model: { modelId: 'test', provider: 'test', version: 'v3' },
      onError: vi.fn(onErrorImpl),
      logger: logger as any,
    }) as DurableStreamAdapterResult<any>;

    await emitChunkEvent(pubsub, runId, { type: 'start', runId, from: 'AGENT', payload: {} } as any);
    await waitForEventDelivery();
    failSubscribe();
    await expect(ready).rejects.toThrow('subscribe failed');

    let error: unknown;
    const types: string[] = [];
    try {
      for await (const chunk of output.fullStream) types.push(chunk.type);
    } catch (e) {
      error = e;
    }

    // The callback failure is contained: it is logged, and the original
    // subscription error still rejects ready and the output stream.
    expect(types).toEqual(['start']);
    expect(error).toBe(subscribeError);
    expect(logger.error).toHaveBeenCalledWith('[DurableAgentStream] onError callback error:', expect.any(Error));
    await pubsub.close();
  });

  it('keeps the run error when the subscription fails after it', async () => {
    // Delivery already ended the stream with the run error before the
    // subscription fails; a failed subscriber must not add another terminal
    // callback or a synthetic finish/abort.
    const { pubsub, failSubscribe } = createFailingSubscribePubSub('replay');
    const runId = 'run-error-then-subscribe-failure';
    const onError = vi.fn();
    const onFinish = vi.fn();
    const onAbort = vi.fn();

    const { output, ready, waitForEventDelivery } = createDurableAgentStream({
      pubsub,
      runId,
      messageId: `msg-${runId}`,
      model: { modelId: 'test', provider: 'test', version: 'v3' },
      onError,
      onFinish,
      onAbort,
    }) as DurableStreamAdapterResult<any>;

    await emitChunkEvent(pubsub, runId, { type: 'start', runId, from: 'AGENT', payload: {} } as any);
    await emitChunkEvent(pubsub, runId, {
      type: 'step-start',
      runId,
      from: 'AGENT',
      payload: { messageId: `msg-${runId}`, request: {}, warnings: [] },
    } as any);
    await emitErrorEvent(pubsub, runId, new Error('run failed'), undefined, 'reject');
    await waitForEventDelivery();
    failSubscribe();
    await expect(ready).rejects.toThrow('subscribe failed');

    const types: string[] = [];
    let error: unknown;
    try {
      for await (const chunk of output.fullStream) types.push(chunk.type);
    } catch (e) {
      error = e;
    }

    expect(types).toEqual(['start', 'step-start']);
    expect((error as Error)?.message).toBe('run failed');
    // Exactly one terminal notification, for the original run error.
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]![0] as { error: Error }).error.message).toBe('run failed');
    expect(onFinish).not.toHaveBeenCalled();
    expect(onAbort).not.toHaveBeenCalled();
    await pubsub.close();
  });
});
