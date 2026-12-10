import { describe, expect, it } from 'vitest';
import type { RpcActivity, RpcSessionActivity, RpcStatus } from '../rpc.js';
import { createStatusSource } from './status-source.js';
import type { StatusPort } from './status-source.js';
import type { SessionView } from './view-state.js';

function status(sessionID: string, patch: Partial<RpcStatus> = {}): RpcStatus {
  return {
    sessionID,
    managed: true,
    phase: 'idle',
    pendingTokens: 0,
    messageThreshold: 60_000,
    observationTokens: 0,
    observationThreshold: 40_000,
    bufferedChunks: 0,
    models: { observer: 'anthropic/claude-haiku-5-5', reflector: 'anthropic/claude-haiku-5-5' },
    ...patch,
  };
}

/**
 * An in-memory stand-in for the server part's `status.get` and its two events, limited to what
 * the status source calls. Answers can be held back to order them against events, as a slow
 * location would.
 */
function fakeServer() {
  const state = new Map<string, { status: RpcStatus; activity: RpcActivity[] }>();
  const statusHandlers = new Set<(status: RpcStatus) => void>();
  const activityHandlers = new Set<(entry: RpcSessionActivity) => void>();
  const reconnectHandlers = new Set<() => void>();
  const held: Array<() => void> = [];
  let holding = false;
  let failure: unknown;
  const fetches: string[] = [];

  const port: StatusPort = {
    fetch(sessionID) {
      fetches.push(sessionID);
      // The answer is read when the call is made, as the server would build it.
      const failed = failure;
      const snapshot = structuredClone(state.get(sessionID) ?? { status: status(sessionID), activity: [] });
      return new Promise((resolve, reject) => {
        const answer = () => (failed === undefined ? resolve(snapshot) : reject(failed));
        if (holding) held.push(answer);
        else answer();
      });
    },
    onStatus: handler => {
      statusHandlers.add(handler);
      return () => statusHandlers.delete(handler);
    },
    onActivity: handler => {
      activityHandlers.add(handler);
      return () => activityHandlers.delete(handler);
    },
    onReconnect: handler => {
      reconnectHandlers.add(handler);
      return () => reconnectHandlers.delete(handler);
    },
  };

  return {
    port,
    fetches,
    set(sessionID: string, patch: Partial<RpcStatus>, activity: RpcActivity[] = []) {
      state.set(sessionID, { status: status(sessionID, patch), activity });
    },
    /** Changes the status and publishes `status.changed`, as the server's store does. */
    publish(sessionID: string, patch: Partial<RpcStatus>) {
      const entry = state.get(sessionID) ?? { status: status(sessionID), activity: [] };
      entry.status = { ...entry.status, ...patch };
      state.set(sessionID, entry);
      for (const handler of statusHandlers) handler(structuredClone(entry.status));
    },
    activity(sessionID: string, entry: RpcActivity) {
      const current = state.get(sessionID) ?? { status: status(sessionID), activity: [] };
      current.activity.push(entry);
      state.set(sessionID, current);
      for (const handler of activityHandlers) handler({ ...entry, sessionID });
    },
    reconnect() {
      for (const handler of reconnectHandlers) handler();
    },
    hold() {
      holding = true;
    },
    release() {
      holding = false;
      for (const answer of held.splice(0)) answer();
    },
    fail(error: unknown) {
      failure = error;
    },
    listeners: () => statusHandlers.size + activityHandlers.size + reconnectHandlers.size,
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

  it('shows the unmanaged state when the location has no server part', async () => {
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
    const errors = console.error;
    console.error = () => {};
    try {
      source.watch('ses_a', () => {
        throw new Error('view failed');
      });
      const footer = watcher(source, 'ses_a');
      await settle();
      server.publish('ses_a', { phase: 'buffering' });
      expect(footer.latest()?.status?.phase).toBe('buffering');
    } finally {
      console.error = errors;
    }
  });

  it('stops listening to the server when disposed', () => {
    const server = fakeServer();
    const source = createStatusSource(server.port);
    expect(server.listeners()).toBe(3);
    source.dispose();
    expect(server.listeners()).toBe(0);
  });
});
