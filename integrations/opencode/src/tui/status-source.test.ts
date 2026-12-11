import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { status } from '../../test/tui/fixtures/status.js';
import type { EventHandlers } from '../host/tui-rpc.js';
import { activitySchema, sessionActivitySchema, statusSchema } from '../rpc.js';
import type { RpcActivity, RpcStatus } from '../rpc.js';
import type { SessionView } from '../ui/view-state.js';
import { createStatusSource } from './status-source.js';
import type { StatusPort } from './status-source.js';

const statusAnswer = z.strictObject({ status: statusSchema, activity: z.array(activitySchema) });

/**
 * An in-memory stand-in for the server part's `status.get` and its two events, limited to what
 * the status source calls. Every answer and event goes through the RPC schemas, so the fake cannot
 * send what the real server never would. Like the host's shared event stream, dropping the stream
 * ends every subscription, and only subscriptions made after that receive events again.
 */
function fakeServer() {
  const state = new Map<string, { status: RpcStatus; activity: RpcActivity[] }>();
  let subscribers = new Set<EventHandlers>();
  const reconnectHandlers = new Set<() => void>();
  const held: Array<() => void> = [];
  let holding = false;
  let failure: unknown;
  const fetches: string[] = [];

  /** The session's stored state, created at rest when first touched. */
  const stored = (sessionID: string) => {
    const entry = state.get(sessionID) ?? { status: status({}, sessionID), activity: [] };
    state.set(sessionID, entry);
    return entry;
  };

  const port: StatusPort = {
    fetch(sessionID) {
      fetches.push(sessionID);
      // The answer is read when the call is made, as the server would build it.
      const failed = failure;
      const answer = statusAnswer.parse(structuredClone(stored(sessionID)));
      return new Promise((resolve, reject) => {
        /** Settles the call with the answer or the configured failure. */
        const settle = () => (failed === undefined ? resolve(answer) : reject(failed));
        if (holding) held.push(settle);
        else settle();
      });
    },
    subscribe(handlers) {
      subscribers.add(handlers);
      const current = subscribers;
      return () => current.delete(handlers);
    },
    onReconnect(handler) {
      reconnectHandlers.add(handler);
      return () => reconnectHandlers.delete(handler);
    },
  };

  return {
    port,
    fetches,
    /** Sets a session's state without publishing, as changes made while disconnected. */
    set(sessionID: string, patch: Partial<RpcStatus>, activity: RpcActivity[] = []) {
      state.set(sessionID, { status: status(patch, sessionID), activity: activity.map(e => activitySchema.parse(e)) });
    },
    /** Changes the status and publishes `status.changed`, as the server's store does. */
    publish(sessionID: string, patch: Partial<RpcStatus>) {
      const entry = stored(sessionID);
      entry.status = statusSchema.parse({ ...entry.status, ...patch });
      for (const handlers of [...subscribers]) handlers.status(structuredClone(entry.status));
    },
    activity(sessionID: string, entry: RpcActivity) {
      stored(sessionID).activity.push(activitySchema.parse(entry));
      const event = sessionActivitySchema.parse({ ...entry, sessionID });
      for (const handlers of [...subscribers]) handlers.activity(event);
    },
    /**
     * Sends a payload outside the RPC schema, as a broken or a newer server part might. The
     * handler's parameter type is the contract's; the fake bypasses it on purpose.
     */
    raw(name: 'status' | 'activity', payload: unknown) {
      for (const handlers of [...subscribers]) Reflect.apply(handlers[name], handlers, [payload]);
    },
    /** Ends the shared stream: every current subscription is finished. */
    drop() {
      subscribers = new Set();
    },
    reconnect() {
      for (const handler of reconnectHandlers) handler();
    },
    hold() {
      holding = true;
    },
    release() {
      holding = false;
      for (const settle of held.splice(0)) settle();
    },
    fail(error: unknown) {
      failure = error;
    },
    listeners: () => subscribers.size + reconnectHandlers.size,
  };
}

/** Lets pending promise callbacks run. */
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

/** Watches a session and keeps the latest view, as a footer would. */
function watcher(source: ReturnType<typeof createStatusSource>, sessionID: string) {
  const seen: SessionView[] = [];
  const stop = source.watch(sessionID, view => seen.push(view));
  return { latest: () => seen.at(-1), seen, stop };
}

/** Silences the error log of a test that triggers it on purpose. */
async function quietly(run: () => Promise<void>) {
  const errors = console.error;
  console.error = () => {};
  try {
    await run();
  } finally {
    console.error = errors;
  }
}

describe('status source', () => {
  it('shows the fetched status of the session once the server answers', async () => {
    const server = fakeServer();
    server.set('ses_a', { pendingTokens: 12_000 }, [{ at: 1, kind: 'observation', text: 'Observed' }]);
    const source = createStatusSource(server.port);
    const footer = watcher(source, 'ses_a');
    expect(footer.latest()?.availability).toBe('loading');
    await settle();
    expect(footer.latest()).toMatchObject({ availability: 'ready', status: { pendingTokens: 12_000 } });
    expect(footer.latest()?.activity).toHaveLength(1);
  });

  it('shares one fetch between the footer and the sidebar of the same session', async () => {
    const server = fakeServer();
    const source = createStatusSource(server.port);
    watcher(source, 'ses_a');
    await settle();
    const sidebar = watcher(source, 'ses_a');
    expect(sidebar.latest()?.availability).toBe('ready');
    expect(server.fetches).toEqual(['ses_a']);
  });

  it('keeps a status change that arrives while the fetch is in flight', async () => {
    const server = fakeServer();
    server.set('ses_a', { phase: 'idle', pendingTokens: 1_000 });
    server.hold();
    const source = createStatusSource(server.port);
    const footer = watcher(source, 'ses_a');
    // The answer was built before the observation started; the event is newer.
    server.publish('ses_a', { phase: 'observing', pendingTokens: 50_000 });
    server.release();
    await settle();
    expect(footer.latest()?.status).toMatchObject({ phase: 'observing', pendingTokens: 50_000 });
  });

  it('lists an activity entry once when it arrives both as an event and in the fetch answer', async () => {
    const server = fakeServer();
    server.hold();
    const source = createStatusSource(server.port);
    const sidebar = watcher(source, 'ses_a');
    server.activity('ses_a', { at: 5, kind: 'activation', text: 'Activated 2 chunks' });
    // This fetch answer already holds the entry the event delivered.
    void source.refresh('ses_a');
    server.release();
    await settle();
    expect(sidebar.latest()?.activity).toEqual([{ at: 5, kind: 'activation', text: 'Activated 2 chunks' }]);
  });

  it('ignores events of other sessions but still reports them for toasts', async () => {
    const server = fakeServer();
    const toasts: string[] = [];
    const source = createStatusSource(server.port, { activity: entry => toasts.push(entry.sessionID) });
    const footer = watcher(source, 'ses_a');
    await settle();
    const before = footer.seen.length;
    server.publish('ses_b', { phase: 'reflecting' });
    server.activity('ses_b', { at: 1, kind: 'reflection', text: 'Reflected' });
    expect(footer.seen).toHaveLength(before);
    expect(toasts).toEqual(['ses_b']);
  });

  it('reports a fetched status to the hooks, so an inert server part that sends no events is seen', async () => {
    const server = fakeServer();
    const lastError = { message: 'observation.messageTokens: Too small', at: 1 };
    server.set('ses_a', { managed: false, reason: 'invalid-options', lastError });
    const seen: RpcStatus[] = [];
    const source = createStatusSource(server.port, { status: next => seen.push(next) });
    watcher(source, 'ses_a');
    await settle();
    expect(seen.map(next => next.lastError?.message)).toEqual([lastError.message]);
  });

  it('fetches every watched session again after the event stream reconnects', async () => {
    const server = fakeServer();
    const source = createStatusSource(server.port);
    const footer = watcher(source, 'ses_a');
    await settle();
    // Published while disconnected, so no event reaches the TUI.
    server.set('ses_a', { observationTokens: 9_000 });
    server.reconnect();
    await settle();
    expect(footer.latest()?.status?.observationTokens).toBe(9_000);
  });

  it('keeps receiving status events after the event stream drops and reconnects', async () => {
    const server = fakeServer();
    const source = createStatusSource(server.port);
    const footer = watcher(source, 'ses_a');
    await settle();
    // The old subscription ends with the old stream; only a new one hears later events.
    server.drop();
    server.reconnect();
    await settle();
    server.publish('ses_a', { phase: 'reflecting' });
    expect(footer.latest()?.status?.phase).toBe('reflecting');
    server.activity('ses_a', { at: 9, kind: 'reflection', text: 'Reflected' });
    expect(footer.latest()?.activity.map(entry => entry.text)).toEqual(['Reflected']);
  });

  it('keeps applying events after a malformed one', async () => {
    const server = fakeServer();
    const source = createStatusSource(server.port);
    const footer = watcher(source, 'ses_a');
    await settle();
    await quietly(async () => {
      expect(() => server.raw('status', undefined)).not.toThrow();
      expect(() => server.raw('status', { sessionID: 'ses_a' })).not.toThrow();
      expect(() => server.raw('activity', { sessionID: 'ses_a' })).not.toThrow();
    });
    // The bad payloads changed nothing, and the next good event still applies.
    expect(footer.latest()?.status?.phase).toBe('idle');
    server.publish('ses_a', { phase: 'buffering' });
    expect(footer.latest()?.status?.phase).toBe('buffering');
  });

  it('keeps following a newer server part that sends values this TUI does not know', async () => {
    const server = fakeServer();
    const source = createStatusSource(server.port);
    const footer = watcher(source, 'ses_a');
    await settle();
    server.raw('status', {
      ...status({ managed: false, attach: { done: 2, total: 5 } }),
      reason: 'quota',
      attach: { done: 2, total: 5, eta: 30 },
    });
    expect(footer.latest()?.status).toMatchObject({ managed: false, attach: { done: 2, total: 5 } });
    expect(footer.latest()?.status?.reason).toBeUndefined();
    server.raw('activity', { sessionID: 'ses_a', at: 3, kind: 'migration', text: 'Moved to the new format' });
    expect(footer.latest()?.activity).toEqual([{ at: 3, kind: 'observation', text: 'Moved to the new format' }]);
  });

  it('shows memory as unavailable when the location has no server part', async () => {
    for (const type of ['rpc.unavailable', 'rpc.method_not_found']) {
      const server = fakeServer();
      server.fail({ type, message: 'RPC is unavailable: mastra-om' });
      const source = createStatusSource(server.port);
      const footer = watcher(source, 'ses_a');
      await settle();
      expect(footer.latest()).toMatchObject({ availability: 'unavailable' });
      expect(footer.latest()?.status).toBeUndefined();
    }
  });

  it('keeps the last status when a refetch fails for another reason', async () => {
    const server = fakeServer();
    server.set('ses_a', { pendingTokens: 3_000 });
    const source = createStatusSource(server.port);
    const footer = watcher(source, 'ses_a');
    await settle();
    server.fail(new TypeError('fetch failed'));
    server.reconnect();
    await settle();
    expect(footer.latest()).toMatchObject({ availability: 'ready', status: { pendingTokens: 3_000 } });
  });

  it('drops a session after its last watcher leaves, and a late answer does not bring it back', async () => {
    const server = fakeServer();
    server.hold();
    const source = createStatusSource(server.port);
    const footer = watcher(source, 'ses_a');
    footer.stop();
    server.release();
    await settle();
    expect(source.current('ses_a')).toBeUndefined();
    expect(footer.seen).toHaveLength(1);
  });

  it('keeps telling other watchers when one listener throws', async () => {
    const server = fakeServer();
    const source = createStatusSource(server.port);
    await quietly(async () => {
      source.watch('ses_a', () => {
        throw new Error('view failed');
      });
      const footer = watcher(source, 'ses_a');
      await settle();
      server.publish('ses_a', { phase: 'buffering' });
      expect(footer.latest()?.status?.phase).toBe('buffering');
    });
  });

  it('stops listening to the server when disposed', () => {
    const server = fakeServer();
    const source = createStatusSource(server.port);
    expect(server.listeners()).toBe(2);
    source.dispose();
    expect(server.listeners()).toBe(0);
  });
});
