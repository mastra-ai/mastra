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
 * The part of a location's plugin context the process-wide subscriber needs.
 *
 * `ctx.event.subscribe` is not scoped to its location: every location's subscription receives
 * every event of the server (packages/core/src/plugin.ts, packages/plugin/src/promise/adapter.ts).
 * Subscribing once per location would handle each event once per open location, so the plugin
 * keeps one subscription per process. Event ids are global, which makes them safe dedupe keys
 * when the subscription moves to another location's stream.
 */
export type EventContext = Pick<Plugin.Context, 'event'>;
