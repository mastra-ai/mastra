// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { usePendingDecisions } from './use-pending-decisions';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('usePendingDecisions', () => {
  it('keeps a later decision pending when an earlier one settles', async () => {
    const { result } = renderHook(() => usePendingDecisions());
    const first = deferred();
    const second = deferred();
    let firstRun: Promise<unknown> | undefined;
    act(() => {
      firstRun = result.current.run('decision-a', () => first.promise);
    });
    act(() => {
      void result.current.run('decision-b', () => second.promise);
    });
    expect([...result.current.pending]).toEqual(['decision-a', 'decision-b']);

    await act(async () => {
      first.resolve();
      await firstRun;
    });
    expect(result.current.pending.has('decision-a')).toBe(false);
    expect(result.current.pending.has('decision-b')).toBe(true);
  });

  it('stops tracking a decision whose action failed', async () => {
    const { result } = renderHook(() => usePendingDecisions());
    const failing = deferred();
    let run: Promise<unknown> | undefined;
    act(() => {
      run = result.current.run('decision-a', () => failing.promise).catch(() => {});
    });
    await act(async () => {
      failing.reject(new Error('refused'));
      await run;
    });
    expect(result.current.pending.size).toBe(0);
  });
});
