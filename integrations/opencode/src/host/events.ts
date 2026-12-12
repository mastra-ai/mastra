import type { OpenCodeEvent } from '@opencode/client';
import type { Plugin } from '@opencode/plugin';

// Space events never reach plugins (packages/plugin/src/promise/event.ts).
type EventType = Exclude<OpenCodeEvent['type'], 'server.connected' | `experimental.space.${string}`>;

export type EventOf<Type extends EventType> = Extract<OpenCodeEvent, { type: Type }>;

/**
 * Subscribed from the start, so a handler registered later misses nothing while a stream reopens.
 * The revert boundary is read on `staged`: rows are gone by `committed`
 * (packages/core/src/session/revert.ts). Shapes: packages/schema/src/session-event.ts.
 */
export const SUBSCRIBED_TYPES = [
  'session.deleted',
  'session.execution.interrupted',
  'session.revert.staged',
  'session.revert.cleared',
  'session.revert.committed',
] as const;

export type SubscribedType = (typeof SUBSCRIBED_TYPES)[number];

// Every location's subscription receives every event of the server, with global ids
// (packages/plugin/src/promise/adapter.ts), so the plugin keeps one subscription per process.
export type EventContext = Pick<Plugin.Context, 'event'>;
