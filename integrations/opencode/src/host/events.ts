import type { OpenCodeEvent } from '@opencode/client';
import type { Plugin } from '@opencode/plugin';

/**
 * Event types a plugin can subscribe to. Space events never reach plugins
 * (packages/plugin/src/promise/event.ts).
 */
export type EventType = Exclude<OpenCodeEvent['type'], 'server.connected' | `experimental.space.${string}`>;

/** The event of one type, as `ctx.event.subscribe` delivers it. */
export type EventOf<Type extends EventType> = Extract<OpenCodeEvent, { type: Type }>;

/**
 * Every event type the plugin reacts to, subscribed from the start so no handler registered
 * later misses events while a stream reopens. A deleted session is cleared, an interrupted
 * execution aborts a blocking Observer call, and a committed revert drops reverted units.
 *
 * A staged revert (`data.revert.messageID`) is where the revert boundary must be resolved: by the
 * time `session.revert.committed` fires, OpenCode has already deleted the reverted rows
 * (packages/core/src/session/projector.ts, packages/core/src/session/revert.ts), and message ids
 * do not order reliably for queued prompts. A cleared revert drops the staged boundary. Event
 * shapes: packages/schema/src/session-event.ts.
 */
export const SUBSCRIBED_TYPES = [
  'session.deleted',
  'session.execution.interrupted',
  'session.revert.staged',
  'session.revert.cleared',
  'session.revert.committed',
] as const;

/** An event type a server module can handle through `runtime.events.on`. */
export type SubscribedType = (typeof SUBSCRIBED_TYPES)[number];

/**
 * The part of a location's plugin context the process-wide subscriber needs.
 *
 * `ctx.event.subscribe` is not scoped to its location: every location's subscription receives
 * every event of the server (packages/core/src/plugin.ts, packages/plugin/src/promise/adapter.ts).
 * Subscribing once per location would handle each event once per open location, so the plugin
 * keeps one subscription per process. Event ids are global, which makes them safe dedupe keys
 * when the subscription moves to another location's stream.
 */
export type EventContext = Pick<Plugin.Context, 'event'>;
