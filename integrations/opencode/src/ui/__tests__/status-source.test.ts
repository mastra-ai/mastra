import type { RpcEventPayload } from '@opencode/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { status } from '../../__tests__/__fixtures__/status.js';
import { activitySchema, sessionActivitySchema, statusSchema } from '../../rpc.js';
import type { MastraOm, RpcActivity, RpcSessionActivity, RpcStatus } from '../../rpc.js';
import type { MastraOmClient } from '../rpc-client.js';
import { createStatusSource, subscribeEvents } from '../status-source.js';
import type { RawHandlers, SessionView, StatusHooks, StatusPort } from '../status-source.js';

const statusAnswer = z.strictObject({ status: statusSchema, activity: z.array(activitySchema) });

// The server part's `status.get` and its two events in memory. Like the host's shared stream,
// `drop` ends every subscription; only those made afterwards hear events again.
function fakeServer() {
  const state = new Map<string, { status: RpcStatus; activity: RpcActivity[] }>();
  let subscribers = new Set<RawHandlers>();
  const reconnects = new Set<() => void>();
  const timers = new Set<() => void>();
  const held: Array<() => void> = [];
  let holding = false;
  let failure: unknown;
  const fetches: Array<{ sessionID: string; directory: string }> = [];
  const answered: string[] = [];
  const stored = (sessionID: string) => {
    const entry = state.get(sessionID) ?? { status: status({}, sessionID), activity: [] };
    state.set(sessionID, entry);
    return entry;
  };
  const port: StatusPort = {
    fetch(sessionID, directory) {
      fetches.push({ sessionID, directory });
      const failed = failure;
      // Built when the call is made, as the server would.
      const answer = statusAnswer.parse(structuredClone(stored(sessionID)));
      return new Promise((resolve, reject) => {
        const settle = () => (failed === undefined ? resolve(answer) : reject(failed));
        if (holding) held.push(settle);
        else settle();
      });
    },
    missing: error => (error as { type?: string }).type === 'rpc.unavailable',
    subscribe(handlers) {
      const current = subscribers;
      current.add(handlers);
      return () => current.delete(handlers);
    },
    onReconnect: handler => (reconnects.add(handler), () => reconnects.delete(handler)),
    every: (_ms, run) => (timers.add(run), () => timers.delete(run)),
    answered: directory => void answered.push(directory),
  };
  return {
    port,
    fetches,
    answered,
    set(sessionID: string, patch: Partial<RpcStatus>, activity: RpcActivity[] = []) {
      state.set(sessionID, { status: status(patch, sessionID), activity });
    },
    publish(sessionID: string, patch: Partial<RpcStatus>) {
      const entry = stored(sessionID);
      entry.status = statusSchema.parse({ ...entry.status, ...patch });
      for (const handlers of [...subscribers]) handlers.status(structuredClone(entry.status));
    },
    activity(sessionID: string, entry: RpcActivity) {
      stored(sessionID).activity.push(activitySchema.parse(entry));
      for (const handlers of [...subscribers]) handlers.activity(sessionActivitySchema.parse({ ...entry, sessionID }));
    },
    raw(name: 'status' | 'activity', payload: unknown) {
      for (const handlers of [...subscribers]) handlers[name](payload);
    },
    drop: () => void (subscribers = new Set()),
    reconnect: () => reconnects.forEach(handler => handler()),
    tick: () => timers.forEach(run => run()),
    hold: () => void (holding = true),
    release() {
      holding = false;
      for (const settle of held.splice(0)) settle();
    },
    fail: (error: unknown) => void (failure = error),
  };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

function start(hooks?: StatusHooks) {
  const server = fakeServer();
  const source = createStatusSource(server.port, hooks);
  const watch = (sessionID = 'ses_a', directory = '/repo') => {
    const seen: SessionView[] = [];
    const stop = source.watch(sessionID, directory, view => seen.push(view));
    return { seen, stop, latest: () => seen.at(-1) };
  };
  return { server, source, watch };
}

afterEach(() => void vi.restoreAllMocks());

describe('status source', () => {
  it('fetches once per session at its directory, then follows its own events only', async () => {
    const toasts: string[] = [];
    const { server, watch } = start({ activity: entry => toasts.push(entry.sessionID) });
    server.set('ses_a', { pendingTokens: 12_000 }, [{ at: 1, kind: 'observation', text: 'Observed' }]);
    const footer = watch('ses_a', '/repo/wt');
    expect(footer.latest()?.availability).toBe('loading');
    await settle();
    const sidebar = watch('ses_a', '/repo/wt');
    expect(sidebar.latest()).toMatchObject({ availability: 'ready', status: { pendingTokens: 12_000 } });
    expect(server.fetches).toEqual([{ sessionID: 'ses_a', directory: '/repo/wt' }]);

    const before = footer.seen.length;
    server.publish('ses_b', { phase: 'reflecting' });
    server.activity('ses_b', { at: 2, kind: 'reflection', text: 'Reflected' });
    expect(footer.seen).toHaveLength(before);
    expect(toasts).toEqual(['ses_b']);

    server.activity('ses_a', { at: 3, kind: 'failure', text: 'Reflector timed out', role: 'reflector' });
    expect(footer.latest()?.activity.at(-1)).toEqual({
      at: 3,
      kind: 'failure',
      text: 'Reflector timed out',
      role: 'reflector',
    });
    expect(server.answered).toEqual(['/repo/wt']);
  });

  it('keeps a status event that arrives while the fetch is in flight, and lists a repeated entry once', async () => {
    const { server, source, watch } = start();
    server.hold();
    const footer = watch();
    server.publish('ses_a', { phase: 'observing', pendingTokens: 50_000 });
    server.activity('ses_a', { at: 5, kind: 'activation', text: 'Activated 2 chunks' });
    void source.refresh('ses_a');
    server.release();
    await settle();
    expect(footer.latest()?.status).toMatchObject({ phase: 'observing', pendingTokens: 50_000 });
    expect(footer.latest()?.activity).toEqual([{ at: 5, kind: 'activation', text: 'Activated 2 chunks' }]);
  });

  it('subscribes again and refetches after the stream drops and reconnects, and on the timer', async () => {
    const { server, watch } = start();
    const footer = watch();
    await settle();
    server.drop();
    server.set('ses_a', { observationTokens: 9_000 });
    server.reconnect();
    await settle();
    expect(footer.latest()?.status?.observationTokens).toBe(9_000);
    server.publish('ses_a', { phase: 'reflecting' });
    expect(footer.latest()?.status?.phase).toBe('reflecting');
    // An idle session publishes nothing when its thresholds change.
    server.set('ses_a', { messageThreshold: 30_000 });
    server.tick();
    await settle();
    expect(footer.latest()?.status?.messageThreshold).toBe(30_000);
  });

  it('skips a malformed payload and reads a newer server part leniently', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { server, watch } = start();
    const footer = watch();
    await settle();
    server.raw('status', { sessionID: 'ses_a' });
    server.raw('activity', { sessionID: 'ses_a' });
    expect(footer.latest()?.status?.phase).toBe('idle');
    server.raw('status', {
      ...status({ attach: { done: 2, total: 5 } }),
      reason: 'quota',
      attach: { done: 2, total: 5, eta: 30 },
    });
    expect(footer.latest()?.status).toMatchObject({ attach: { done: 2, total: 5 } });
    expect(footer.latest()?.status?.reason).toBeUndefined();
    server.raw('activity', { sessionID: 'ses_a', at: 3, kind: 'migration', text: 'Moved' });
    expect(footer.latest()?.activity).toEqual([{ at: 3, kind: 'observation', text: 'Moved' }]);
  });

  it.each([
    [{ type: 'rpc.unavailable', message: 'RPC is unavailable' }, 'unavailable'],
    [new TypeError('fetch failed'), 'failed'],
  ])(
    'marks a failed first fetch %s as %s, and keeps the last status on a failed refetch',
    async (error, availability) => {
      const { server, watch } = start();
      server.fail(error);
      const other = watch('ses_b');
      await settle();
      expect(other.latest()?.availability).toBe(availability);
      server.fail(undefined);
      server.set('ses_a', { pendingTokens: 3_000 });
      const footer = watch();
      await settle();
      server.fail(new TypeError('fetch failed'));
      server.reconnect();
      await settle();
      expect(footer.latest()).toMatchObject({ availability: 'ready', status: { pendingTokens: 3_000 } });
    },
  );

  it('refetches at the new directory after the session moves', async () => {
    const { server, watch } = start();
    const first = watch('ses_a', '/repo');
    await settle();
    watch('ses_a', '/repo-wt');
    first.stop();
    await settle();
    expect(server.fetches.map(fetch => fetch.directory)).toEqual(['/repo', '/repo-wt']);
  });

  it('drops a session after its last watcher leaves, and a late answer does not bring it back', async () => {
    const { server, source, watch } = start();
    server.hold();
    const footer = watch();
    footer.stop();
    server.release();
    await settle();
    expect(source.current('ses_a')).toBeUndefined();
    expect(footer.seen).toHaveLength(1);
  });
});

type EventName = 'status.changed' | 'activity';
type Payload<Name extends EventName> = RpcEventPayload<typeof MastraOm, Name>;

// One event's stream; an aborted signal ends a subscription, as in the client.
function stream<T>() {
  const subscribers = new Set<(value: T) => void>();
  return {
    async *iterate(signal?: AbortSignal): AsyncGenerator<T> {
      const queue: T[] = [];
      let wake = () => {};
      const push = (value: T) => {
        queue.push(value);
        wake();
      };
      subscribers.add(push);
      signal?.addEventListener('abort', () => wake());
      try {
        while (!signal?.aborted) {
          const next = queue.shift();
          if (next !== undefined) yield next;
          else await new Promise<void>(resolve => (wake = resolve));
        }
      } finally {
        subscribers.delete(push);
      }
    },
    send: (value: T) => subscribers.forEach(push => push(value)),
    size: () => subscribers.size,
  };
}

it('hands both TUI events to their handlers until stopped', async () => {
  const streams: { [Name in EventName]: ReturnType<typeof stream<Payload<Name>>> } = {
    'status.changed': stream(),
    activity: stream(),
  };
  const events: MastraOmClient['events'] = {
    subscribe: (name, options) => streams[name].iterate(options?.signal),
    on: () => () => {},
  };
  const meta = { id: 'evt_1', created: 0, location: { directory: '/repo' } } as const;
  const seen: Array<RpcStatus['phase'] | RpcSessionActivity['kind']> = [];
  const stop = subscribeEvents(events, {
    status: next => seen.push((next as RpcStatus).phase),
    activity: entry => seen.push((entry as RpcSessionActivity).kind),
  });
  await settle();
  streams['status.changed'].send({
    ...meta,
    type: 'rpc.mastra-om.status.changed',
    data: { status: status({ phase: 'observing' }) },
  });
  streams.activity.send({
    ...meta,
    type: 'rpc.mastra-om.activity',
    data: { sessionID: 'ses_a', at: 1, kind: 'activation', text: '' },
  });
  await settle();
  expect(seen).toEqual(['observing', 'activation']);
  stop();
  await settle();
  expect(streams['status.changed'].size() + streams.activity.size()).toBe(0);
});
