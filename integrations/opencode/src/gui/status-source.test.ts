import { describe, expect, it } from 'vitest';
import { MastraOm } from '../rpc.js';
import type { RpcActivity, RpcSessionActivity, RpcStatus } from '../rpc.js';
import type { SessionView } from '../ui/view-state.js';
import { REFRESH_INTERVAL, createStatusSource } from './status-source.js';
import type { StatusPort } from './status-source.js';

/** A managed, idle session. */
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
    models: { observer: '', reflector: '' },
    ...patch,
  };
}

/**
 * One OpenCode server in memory, limited to what the status source uses: `status.get` answered
 * from `sessions` (or rejected as a server without the server part), the two RPC events, the
 * event stream's reconnect, and the refresh timer. `hold()` keeps the next answers back until
 * `release()`, so a test can deliver an event while a fetch is in flight.
 */
function fakeServer(options: { serverPart?: boolean } = {}) {
  const sessions = new Map<string, { status: RpcStatus; activity: RpcActivity[] }>();
  const fetched: { sessionID: string; directory: string }[] = [];
  const answered: string[] = [];
  const statusListeners = new Set<(status: RpcStatus) => void>();
  const activityListeners = new Set<(entry: RpcSessionActivity) => void>();
  const reconnectListeners = new Set<() => void>();
  const timers = new Set<() => void>();
  let held: (() => void)[] | undefined;

  const port: StatusPort = {
    async fetch(sessionID, directory, signal) {
      fetched.push({ sessionID, directory });
      if (held !== undefined) await new Promise<void>(resolve => held!.push(resolve));
      if (signal.aborted) throw new Error('aborted');
      if (options.serverPart === false) throw { type: 'rpc.unavailable', message: 'RPC is unavailable: mastra-om' };
      const session = sessions.get(sessionID);
      if (session === undefined) throw { type: 'rpc.internal', message: 'unknown session' };
      // Only what the real server part can answer.
      return MastraOm.methods['status.get'].output.parse(structuredClone(session));
    },
    missing: error => typeof error === 'object' && error !== null && 'type' in error && error.type === 'rpc.unavailable',
    answered: directory => void answered.push(directory),
    onStatus: handler => add(statusListeners, handler),
    onActivity: handler => add(activityListeners, handler),
    onReconnect: handler => add(reconnectListeners, handler),
    every(ms, run) {
      expect(ms).toBe(REFRESH_INTERVAL);
      return add(timers, run);
    },
  };

  return {
    port,
    sessions,
    fetched,
    answered,
    /** The server part publishes a status change, as it does after every engine step. */
    publish(next: RpcStatus) {
      const { status: checked } = MastraOm.events['status.changed'].schema.parse({ status: next });
      sessions.set(next.sessionID, { status: checked, activity: sessions.get(next.sessionID)?.activity ?? [] });
      for (const listener of statusListeners) listener(checked);
    },
    /** The server part records an activity entry and publishes it. */
    record(entry: RpcSessionActivity) {
      const checked = MastraOm.events.activity.schema.parse(entry);
      sessions.get(entry.sessionID)?.activity.push({ at: checked.at, kind: checked.kind, text: checked.text });
      for (const listener of activityListeners) listener(checked);
    },
    reconnect: () => reconnectListeners.forEach(listener => listener()),
    tick: () => timers.forEach(timer => timer()),
    hold: () => void (held = []),
    release() {
      const waiting = held ?? [];
      held = undefined;
      waiting.forEach(resolve => resolve());
    },
    listeners: () => statusListeners.size + activityListeners.size + reconnectListeners.size + timers.size,
  };
}

/** Adds a listener to a set and returns its removal. */
function add<T>(set: Set<T>, item: T): () => void {
  set.add(item);
  return () => void set.delete(item);
}

/** Lets pending fetches settle. */
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

/** Watches a session and records every view it reports. */
function watch(source: ReturnType<typeof createStatusSource>, sessionID: string, directory = '/repo') {
  const views: SessionView[] = [];
  const stop = source.watch(sessionID, directory, view => views.push(view));
  return { views, stop, last: () => views.at(-1) };
}

describe('desktop status source', () => {
  it('fetches a session when the pill first shows it, at the session directory', async () => {
    const server = fakeServer();
    server.sessions.set('ses_a', { status: status('ses_a', { pendingTokens: 1_000 }), activity: [] });
    const source = createStatusSource(server.port);

    const pill = watch(source, 'ses_a', '/repo/worktree');
    expect(pill.last()?.availability).toBe('loading');
    await settle();

    expect(server.fetched).toEqual([{ sessionID: 'ses_a', directory: '/repo/worktree' }]);
    expect(pill.last()?.status?.pendingTokens).toBe(1_000);
  });

  it('applies events for the watched session and ignores those of other sessions', async () => {
    const server = fakeServer();
    server.sessions.set('ses_a', { status: status('ses_a'), activity: [] });
    const source = createStatusSource(server.port);
    const pill = watch(source, 'ses_a');
    await settle();

    server.publish(status('ses_b', { phase: 'reflecting' }));
    server.record({ sessionID: 'ses_b', at: 1, kind: 'reflection', text: 'other session' });
    expect(pill.last()?.status?.phase).toBe('idle');
    expect(pill.last()?.activity).toEqual([]);

    server.publish(status('ses_a', { phase: 'observing', pendingTokens: 62_000 }));
    server.record({ sessionID: 'ses_a', at: 2, kind: 'observation', text: 'Observed 12 messages' });
    server.record({ sessionID: 'ses_a', at: 3, kind: 'failure', text: 'Reflector timed out', role: 'reflector' });
    expect(pill.last()?.status).toMatchObject({ phase: 'observing', pendingTokens: 62_000 });
    // The role stays, so the menu can name agents.reflector.model.
    expect(pill.last()?.activity).toEqual([
      { at: 2, kind: 'observation', text: 'Observed 12 messages' },
      { at: 3, kind: 'failure', text: 'Reflector timed out', role: 'reflector' },
    ]);
  });

  it('keeps a status event that arrives while the first fetch is still in flight', async () => {
    const server = fakeServer();
    server.sessions.set('ses_a', { status: status('ses_a', { phase: 'idle' }), activity: [] });
    server.hold();
    const source = createStatusSource(server.port);
    const pill = watch(source, 'ses_a');

    // The fetch read the idle state; then the server part starts observing and publishes it.
    const stale = structuredClone(server.sessions.get('ses_a')!);
    server.publish(status('ses_a', { phase: 'observing' }));
    server.sessions.set('ses_a', stale);
    server.release();
    await settle();

    expect(pill.last()?.status?.phase).toBe('observing');
    expect(pill.last()?.availability).toBe('ready');
  });

  it('shows the unmanaged state, not an error, on a server without the server part', async () => {
    const server = fakeServer({ serverPart: false });
    const source = createStatusSource(server.port);
    const pill = watch(source, 'ses_a');
    await settle();

    expect(pill.last()).toEqual({ sessionID: 'ses_a', availability: 'unavailable', activity: [] });
  });

  it('keeps the last status when a refresh fails for another reason', async () => {
    const server = fakeServer();
    server.sessions.set('ses_a', { status: status('ses_a', { pendingTokens: 5_000 }), activity: [] });
    const source = createStatusSource(server.port);
    const pill = watch(source, 'ses_a');
    await settle();

    server.sessions.delete('ses_a');
    await source.refresh('ses_a');
    expect(pill.last()?.status?.pendingTokens).toBe(5_000);
  });

  it('fetches again after the event stream reconnects and on the refresh timer', async () => {
    const server = fakeServer();
    server.sessions.set('ses_a', { status: status('ses_a'), activity: [] });
    const source = createStatusSource(server.port);
    const pill = watch(source, 'ses_a');
    await settle();

    // Changed while the stream was down: no event reached the window.
    server.sessions.set('ses_a', {
      status: status('ses_a', { observationTokens: 9_000 }),
      activity: [{ at: 5, kind: 'activation', text: 'Activated 2 chunks' }],
    });
    server.reconnect();
    await settle();
    expect(pill.last()?.status?.observationTokens).toBe(9_000);
    expect(pill.last()?.activity).toHaveLength(1);

    server.sessions.set('ses_a', { status: status('ses_a', { observationTokens: 11_000 }), activity: [] });
    server.tick();
    await settle();
    expect(pill.last()?.status?.observationTokens).toBe(11_000);
    // The activity seen before stays; the answer only adds to it.
    expect(pill.last()?.activity).toHaveLength(1);
    expect(server.fetched).toHaveLength(3);
  });

  it('asks the new directory after the session moves to another worktree', async () => {
    const server = fakeServer();
    server.sessions.set('ses_a', { status: status('ses_a'), activity: [] });
    const source = createStatusSource(server.port);
    const first = watch(source, 'ses_a', '/repo');
    await settle();
    // The host hands the moved session to the pill as a new object before the old watch ends.
    const second = watch(source, 'ses_a', '/repo-wt');
    first.stop();
    await settle();

    expect(server.fetched.map(fetch => fetch.directory)).toEqual(['/repo', '/repo-wt']);
    expect(second.last()?.availability).toBe('ready');
  });

  it('forgets a session nobody shows anymore, and drops its late answer', async () => {
    const server = fakeServer();
    server.sessions.set('ses_a', { status: status('ses_a'), activity: [] });
    server.hold();
    const source = createStatusSource(server.port);
    const pill = watch(source, 'ses_a');
    pill.stop();
    server.release();
    await settle();

    expect(source.current('ses_a')).toBeUndefined();
    expect(pill.views).toHaveLength(1);
    server.reconnect();
    await settle();
    expect(server.fetched).toHaveLength(1);
  });

  it('reports the directory of a watched session whose event arrives, and of no other', async () => {
    const server = fakeServer();
    server.sessions.set('ses_a', { status: status('ses_a'), activity: [] });
    const source = createStatusSource(server.port);
    watch(source, 'ses_a', '/repo/wt');
    await settle();

    server.publish(status('ses_b'));
    server.publish(status('ses_a', { phase: 'observing' }));
    server.record({ sessionID: 'ses_a', at: 1, kind: 'activation', text: 'Activated' });
    // The RPC client drops a missing mark for that location on each of these.
    expect(server.answered).toEqual(['/repo/wt', '/repo/wt']);
  });

  it('fetches every watched session again after a threshold change, with no event to prompt it', async () => {
    const server = fakeServer();
    server.sessions.set('ses_a', { status: status('ses_a'), activity: [] });
    server.sessions.set('ses_b', { status: status('ses_b'), activity: [] });
    const source = createStatusSource(server.port);
    const a = watch(source, 'ses_a');
    const b = watch(source, 'ses_b');
    await settle();

    // An idle session publishes nothing when its thresholds change.
    server.sessions.set('ses_a', { status: status('ses_a', { messageThreshold: 30_000 }), activity: [] });
    server.sessions.set('ses_b', { status: status('ses_b', { messageThreshold: 30_000 }), activity: [] });
    await source.refreshAll();

    expect(a.last()?.status?.messageThreshold).toBe(30_000);
    expect(b.last()?.status?.messageThreshold).toBe(30_000);
  });

  it('removes every listener and timer when the window unloads the plugin', () => {
    const server = fakeServer();
    const source = createStatusSource(server.port);
    expect(server.listeners()).toBe(4);
    source.dispose();
    expect(server.listeners()).toBe(0);
  });
});
