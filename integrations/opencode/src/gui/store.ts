import { RPC_ID } from '../constants.js';
import type { RpcSessionActivity } from '../rpc.js';
import { retryCold, rpcError, serverMissing } from '../ui/rpc-client.js';
import type { MastraOmClient } from '../ui/rpc-client.js';
import { createStatusSource } from '../ui/status-source.js';
import type { RawHandlers, SessionView, StatusSource } from '../ui/status-source.js';

// The servers as the window sees them: RPC calls, events, and the memory status of the session in
// front. OpenCode paths are under packages/desktop/apps/desktop/src/plugin_host at v2.6.7.

/** The key of this computer's server (`ServerInfo.key`). */
export const LOCAL_SERVER = 'local';

/** Seconds; the app waits 10 minutes by default. */
const READ_TIMEOUT = 30;

type Method = Exclude<keyof MastraOmClient, 'events'>;
type Input<M extends Method> = Parameters<MastraOmClient[M]>[0];
type Output<M extends Method> = Awaited<ReturnType<MastraOmClient[M]>>;

export interface Target {
  readonly server: string;
  readonly sessionID: string;
  readonly directory: string;
}

export interface Store {
  /** Moves on every change of what the pill or its menu draws. */
  readonly changed: ScriptSignal<[]>;
  /** The session in front, on whichever server it is. */
  target(): Target | undefined;
  view(target: Target): SessionView | undefined;
  refresh(target: Target): Promise<void>;
  refreshAll(): Promise<void>;
  /** Rejects with the shape `rpcError` reads. Without a directory, the server's default location answers. */
  call<M extends Method>(
    method: M,
    input: Input<M>,
    at: { readonly server: string; readonly directory?: string },
  ): Promise<Output<M>>;
}

/** Call once in setup. */
export function createStore(
  ctx: WindowContext,
  onActivity: (server: string, entry: RpcSessionActivity) => void,
): Store {
  const { Server, Sessions } = ctx.services;
  const changed = ctx.CreateSignal<[]>();
  const sources = new Map<string, StatusSource>();
  const feeds = new Map<string, RawHandlers>();

  const call: Store['call'] = (method, input, { server, directory }) =>
    retryCold(async () => {
      const response = await Server.RpcAsync(RPC_ID, method, input, {
        server,
        ...(directory === undefined ? {} : { directory }),
        ...(method.endsWith('.get') ? { timeout: READ_TIMEOUT } : {}),
      });
      if (response.ok) return response.json?.output;
      // `{ type, message, data }` from the server; nothing when it did not answer.
      throw { message: response.error ?? response.text, ...rpcError(response.json) };
    });

  const sourceOf = (server: string): StatusSource => {
    const known = sources.get(server);
    if (known !== undefined) return known;
    const source = createStatusSource(
      {
        fetch: (sessionID, directory) => call('status.get', { sessionID }, { server, directory }),
        missing: serverMissing,
        subscribe(handlers) {
          feeds.set(server, handlers);
          return () => feeds.delete(server);
        },
        // Only for the server of the session in front, the one that is watched (services/watch.rs).
        onReconnect(handler) {
          const connection = Server.Connected.Connect(up => {
            if (up) handler();
          });
          return () => connection.Disconnect();
        },
        every(ms, run) {
          const timer = setInterval(run, ms);
          return () => clearInterval(timer);
        },
      },
      { activity: entry => onActivity(server, entry) },
    );
    sources.set(server, source);
    return source;
  };

  // The app hands over any event of a server's stream by its type's prefix (runtime/lifecycle/signals.rs).
  events(Server, `rpc.${RPC_ID}.`).Connect(event => {
    sourceOf(event.serverId);
    const feed = feeds.get(event.serverId);
    if (event.type === `rpc.${RPC_ID}.status.changed`) feed?.status(event.data?.status);
    else if (event.type === `rpc.${RPC_ID}.activity`) feed?.activity(event.data);
  });

  let target: Target | undefined;
  let stop: (() => void) | undefined;
  const follow = () => {
    const session = Sessions.Routed();
    const next = session?.id
      ? { server: session.serverId, sessionID: session.id, directory: session.directory }
      : undefined;
    if (
      next?.server === target?.server &&
      next?.sessionID === target?.sessionID &&
      next?.directory === target?.directory
    ) {
      return;
    }
    const previous = stop;
    target = next;
    // Before the old watch stops, so a session that only moved keeps its view.
    stop = next && sourceOf(next.server).watch(next.sessionID, next.directory, () => changed.Fire());
    previous?.();
    changed.Fire();
  };
  Sessions.RoutedChanged.Connect(follow);
  // Also fires as the window moves to another server.
  Server.Connected.Connect(follow);
  follow();

  ctx.Disposing.Connect(() => {
    for (const source of sources.values()) source.dispose();
  });

  return {
    changed,
    target: () => target,
    view: at => sources.get(at.server)?.current(at.sessionID),
    refresh: at => sourceOf(at.server).refresh(at.sessionID),
    refreshAll: async () => {
      await Promise.all([...sources.values()].map(source => source.refreshAll()));
    },
    call,
  };
}

/**
 * Every server's events, for toasts of tabs on another server. A copy of the plugin that the app
 * fetched from a remote server is confined to it, and asking for more throws there
 * (`scoped_event_filter`, services/session_peer.rs); its plain feed is that server's.
 */
function events(server: ServerService, prefix: string): Signal<[ServerEvent]> {
  try {
    return server.OnEvent(prefix, { allServers: true });
  } catch {
    return server.OnEvent(prefix);
  }
}
