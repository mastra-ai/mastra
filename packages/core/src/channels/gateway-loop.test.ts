import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HEALTHY_SESSION_MS, INITIAL_BACKOFF_MS, MAX_BACKOFF_MS, runGatewayLoop } from './gateway-loop';
import type { StartGatewaySession } from './gateway-loop';

/** The retry timing. Connections of real `Mastra` instances are covered by `connection-lifecycle.test.ts`. */
function startLoop(start?: StartGatewaySession) {
  const sessions: PromiseWithResolvers<void>[] = [];
  const startSession = vi.fn<StartGatewaySession>(
    start ??
      (async (options, _durationMs, signal) => {
        const session = Promise.withResolvers<void>();
        sessions.push(session);
        signal.addEventListener('abort', () => session.resolve(), { once: true });
        options.waitUntil(session.promise);
        return new Response('listening');
      }),
  );
  const errors: string[] = [];
  const controller = new AbortController();
  const ended = runGatewayLoop({
    startSession,
    signal: controller.signal,
    log: (level, message) => {
      if (level === 'error') errors.push(message);
    },
  });
  return { sessions, startSession, errors, stop: () => (controller.abort(), ended) };
}

/** A login the adapter swallowed: the session ends normally right away. */
const rejectedLogin: StartGatewaySession = async options => {
  options.waitUntil(Promise.resolve());
  return new Response('listening');
};

describe('runGatewayLoop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('doubles the delay after each failed connect, up to the maximum', async () => {
    const { startSession, stop } = startLoop(rejectedLogin);
    await vi.advanceTimersByTimeAsync(0);
    let calls = 1;
    for (const delay of [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, MAX_BACKOFF_MS, MAX_BACKOFF_MS]) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(startSession).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(startSession).toHaveBeenCalledTimes(++calls);
    }
    await stop();
  });

  it.each<[string, StartGatewaySession]>([
    ['is refused', async () => new Response('chat not initialized', { status: 500 })],
    ['never starts a session', async () => new Response('ok')],
    [
      'throws',
      async () => {
        throw new Error('socket hang up');
      },
    ],
    [
      'rejects its session',
      async options => {
        options.waitUntil(Promise.reject(new Error('socket hang up')));
        return new Response('listening');
      },
    ],
  ])('retries after a delay when the listener %s', async (_label, start) => {
    const { startSession, stop } = startLoop(start);
    await vi.advanceTimersByTimeAsync(INITIAL_BACKOFF_MS - 1);
    expect(startSession).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(startSession).toHaveBeenCalledTimes(2);
    await stop();
  });

  it('reconnects at once after a healthy session and resets the delay', async () => {
    const { sessions, startSession, stop } = startLoop();
    await vi.advanceTimersByTimeAsync(0);
    sessions[0]!.resolve();
    await vi.advanceTimersByTimeAsync(INITIAL_BACKOFF_MS);
    expect(startSession).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(HEALTHY_SESSION_MS);
    sessions[1]!.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(startSession).toHaveBeenCalledTimes(3);

    sessions[2]!.resolve();
    await vi.advanceTimersByTimeAsync(INITIAL_BACKOFF_MS);
    expect(startSession).toHaveBeenCalledTimes(4);
    await stop();
  });

  it('says what to check once, after three failures in a row', async () => {
    const { startSession, errors, stop } = startLoop(rejectedLogin);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(startSession).toHaveBeenCalledTimes(2);
    expect(errors).toEqual([]);

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(startSession.mock.calls.length).toBeGreaterThan(5);
    expect(errors).toEqual([expect.stringMatching(/credentials.*permissions or intents/)]);
    await stop();
  });

  it.each(['an open session', 'the retry delay'])('stops during %s without connecting again', async phase => {
    const { sessions, startSession, stop } = startLoop();
    await vi.advanceTimersByTimeAsync(0);
    if (phase === 'the retry delay') {
      sessions[0]!.resolve();
      await vi.advanceTimersByTimeAsync(0);
    }

    await stop();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(startSession).toHaveBeenCalledTimes(1);
  });
});
