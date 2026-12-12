import { afterEach, describe, expect, it, vi } from 'vitest';
import { RequestContext } from '../request-context';
import { fireRunHooks, runHookError } from './run-hooks';
import type { RunFinishEvent } from './run-hooks';

const event: RunFinishEvent = {
  eventId: 'run-1:finish:1',
  agentId: 'agent',
  runId: 'run-1',
  requestContext: new RequestContext(),
  finishReason: 'stop',
  text: 'done',
  totalUsage: {},
};

function logger() {
  return { error: vi.fn() } as any;
}

describe('fireRunHooks', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // A hook that never settles (a hung billing webhook) must not hold the run's step forever.
  it('gives up on a hook that never settles after three 30-second attempts, logs it, and lets the next level run', async () => {
    vi.useFakeTimers();
    const hung = vi.fn(() => new Promise<void>(() => {}));
    const next = vi.fn();
    const log = logger();

    let settled = false;
    const firing = fireRunHooks([{ onFinish: hung }, { onFinish: next }], 'onFinish', event, log).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(30_000 * 3 + 100 + 400 - 1);
    expect(settled).toBe(false);
    expect(next).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    await firing;
    expect(hung).toHaveBeenCalledTimes(3);
    expect(next).toHaveBeenCalledWith(event);
    expect(log.error).toHaveBeenCalledWith(
      'Run hook onFinish failed 3 times; the run continues without it',
      expect.objectContaining({ eventId: event.eventId, runId: 'run-1', agentId: 'agent' }),
    );
  });

  it('stops retrying once a hook succeeds and logs nothing', async () => {
    const flaky = vi.fn().mockRejectedValueOnce(new Error('timeout talking to billing')).mockResolvedValue(undefined);
    const log = logger();

    await fireRunHooks([{ onFinish: flaky }], 'onFinish', event, log);

    expect(flaky).toHaveBeenCalledTimes(2);
    expect(log.error).not.toHaveBeenCalled();
  });
});

describe('runHookError', () => {
  it('gives every thrown value a message', () => {
    const circular: Record<string, unknown> = { code: 7 };
    circular.self = circular;

    expect(runHookError(new TypeError('bad input'))).toEqual({ name: 'TypeError', message: 'bad input' });
    expect(runHookError('plain')).toEqual({ name: 'Error', message: 'plain' });
    expect(runHookError(undefined)).toEqual({ name: 'Error', message: 'undefined' });
    expect(runHookError(circular)).toEqual({ name: 'Error', message: '{"code":7,"self":"[Circular]"}' });
  });
});
