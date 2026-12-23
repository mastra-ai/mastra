import { afterEach, describe, expect, it, vi } from 'vitest';
import { RequestContext } from '../request-context';
import { addRunHookUsage, fireRunHooks, resumedRunHookUsage, runHookError, runHookToolCalls } from './run-hooks';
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

  // A hook that never settles (a hung billing webhook) must not hold the run's step forever, and a
  // second call while the first is still running would bill the same event twice.
  it('gives up on a hook that never settles after one 30-second attempt, logs it, and lets the next level run', async () => {
    vi.useFakeTimers();
    const hung = vi.fn(() => new Promise<void>(() => {}));
    const next = vi.fn();
    const log = logger();

    let settled = false;
    const firing = fireRunHooks([{ onFinish: hung }, { onFinish: next }], 'onFinish', event, log).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(30_000 - 1);
    expect(settled).toBe(false);
    expect(next).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    await firing;
    expect(hung).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith(event);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      'Run hook onFinish did not settle within 30 seconds; the run continues without waiting for it',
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

  // A log transport that is down must not stop the next level's billing hook or fail the run.
  it('still calls the next level when logging a failed hook throws', async () => {
    const failing = vi.fn().mockRejectedValue(new Error('billing is down'));
    const next = vi.fn();
    const log = {
      error: vi.fn(() => {
        throw new Error('log sink is down');
      }),
    } as any;

    await expect(
      fireRunHooks([{ onFinish: failing }, { onFinish: next }], 'onFinish', event, log),
    ).resolves.toBeUndefined();

    expect(failing).toHaveBeenCalledTimes(3);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith(event);
  });
});

describe('addRunHookUsage', () => {
  // A billing hook must not charge a step's missing input count as if it were known.
  it('leaves a total unknown once a step leaves that count out, and keeps explicit zeroes', () => {
    const first = addRunHookUsage(undefined, {
      inputTokens: 10,
      outputTokens: 20,
      totalTokens: 30,
      reasoningTokens: 2,
    });
    const second = addRunHookUsage(first, { outputTokens: 5, reasoningTokens: 1 });
    const third = addRunHookUsage(second, { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 4 });

    expect(first).toEqual({ inputTokens: 10, outputTokens: 20, totalTokens: 30, reasoningTokens: 2 });
    expect(second).toEqual({ outputTokens: 25, reasoningTokens: 3 });
    expect(third).toEqual({ outputTokens: 25, reasoningTokens: 3, cachedInputTokens: 4 });
    expect(addRunHookUsage(undefined, { inputTokens: 0, outputTokens: 0, totalTokens: 0 })).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
  });
});

describe('resumedRunHookUsage', () => {
  // A resumed run's totals must match what its stream restores, or billing disagrees with `totalUsage`.
  it('starts a resumed run from the total its stream restores', () => {
    expect(resumedRunHookUsage(undefined)).toBeUndefined();
    expect(
      resumedRunHookUsage({
        usageCount: { inputTokens: undefined, outputTokens: undefined, totalTokens: undefined },
        usageCountMissing: [],
      }),
    ).toBeUndefined();
    expect(
      resumedRunHookUsage({
        usageCount: { inputTokens: undefined, outputTokens: 4, totalTokens: undefined },
        usageCountMissing: ['inputTokens', 'totalTokens'],
      }),
    ).toEqual({ outputTokens: 4 });
    // Written before the stream recorded unknown counts: the stream treats its counts as unknown.
    expect(
      resumedRunHookUsage({
        usageCount: { inputTokens: 3, outputTokens: 4, totalTokens: 7, reasoningTokens: 1 },
        bufferedSteps: [{}],
      }),
    ).toEqual({ reasoningTokens: 1 });
    expect(
      resumedRunHookUsage({
        usageCount: { inputTokens: undefined, outputTokens: undefined, totalTokens: undefined },
        bufferedSteps: [],
      }),
    ).toBeUndefined();
  });
});

describe('runHookToolCalls', () => {
  it('passes arguments that are not objects through unchanged, and reports missing ones as empty', () => {
    const call = (args: unknown) => ({ type: 'tool-call', payload: { toolCallId: 'c', toolName: 't', args } }) as any;

    expect(
      runHookToolCalls([
        call(['a', 'b']),
        call('raw input'),
        call(7),
        call(undefined),
        call(null),
        call({ q: 1, __mastraMetadata: {} }),
      ]).map(({ args }) => args),
    ).toEqual([['a', 'b'], 'raw input', 7, {}, {}, { q: 1 }]);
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
