import { z } from 'zod';
import { activitySchema, statusSchema } from '../rpc.js';
import type { RpcActivity, RpcSessionActivity, RpcStatus } from '../rpc.js';

// How the TUI and the desktop part read what the server part sends. The RPC schemas are strict,
// which is right for the server's own output but wrong for a UI that may talk to a newer server
// part: a new enum value or a new key inside `attach` would reject the whole payload and freeze
// the footer or the pill. These schemas keep the shape checks and map values a UI does not know to
// a safe fallback.

/** A value from `values`, or `fallback` for anything else. */
function known<const T extends string, const F extends T | undefined>(values: readonly T[], fallback: F) {
  const list: readonly unknown[] = values;
  /** Narrows to one of `values`. */
  const isKnown = (value: unknown): value is T => list.includes(value);
  return z.unknown().transform((value): T | F => (isKnown(value) ? value : fallback));
}

const REASONS = statusSchema.shape.reason.unwrap().options;
const PHASES = statusSchema.shape.phase.options;
const KINDS = activitySchema.shape.kind.options;
const ROLES = activitySchema.shape.role.unwrap().options;

/** `status`; an unknown reason reads as no reason, an unknown phase as idle, extra keys pass. */
const incomingStatus = z.object({
  sessionID: z.string(),
  managed: z.boolean(),
  reason: known(REASONS, undefined).optional(),
  phase: known(PHASES, 'idle'),
  pendingTokens: z.number(),
  messageThreshold: z.number(),
  observationTokens: z.number(),
  observationThreshold: z.number(),
  bufferedChunks: z.number(),
  models: z.object({ observer: z.string(), reflector: z.string() }),
  attach: z.object({ done: z.number(), total: z.number() }).optional(),
  lastError: z.object({ message: z.string(), at: z.number() }).optional(),
});

/**
 * An activity entry; an unknown kind reads as a plain observation entry that never toasts, and an
 * unknown role as absent, so the failure toast names both model settings.
 */
const activityFields = z.object({
  at: z.number(),
  kind: known(KINDS, undefined),
  text: z.string(),
  role: known(ROLES, undefined).optional(),
});

/** Gives an entry of an unknown kind the observation kind and, when empty, a neutral text. */
function neutralKind<E extends z.output<typeof activityFields>>(entry: E) {
  return {
    ...entry,
    kind: entry.kind ?? 'observation',
    // The observation default text would misdescribe an entry of an unknown kind.
    text: entry.kind === undefined && entry.text.trim() === '' ? 'Memory updated' : entry.text,
  };
}

const incomingActivity = activityFields.transform(neutralKind);
const incomingSessionActivity = activityFields.extend({ sessionID: z.string() }).transform(neutralKind);

/** A payload read into the UI's type, or the first problem that rejected it. */
export type Read<T> = { value: T } | { issue: z.core.$ZodIssue | undefined };

/** Reads `payload` with `schema`. */
function read<T>(schema: z.ZodType<T, unknown>, payload: unknown): Read<T> {
  const parsed = schema.safeParse(payload);
  return parsed.success ? { value: parsed.data } : { issue: parsed.error.issues[0] };
}

/** A `status.changed` status. */
export function readStatus(payload: unknown): Read<RpcStatus> {
  return read<RpcStatus>(incomingStatus, payload);
}

/** An `activity` event. */
export function readSessionActivity(payload: unknown): Read<RpcSessionActivity> {
  return read<RpcSessionActivity>(incomingSessionActivity, payload);
}

/** A `status.get` answer. */
export function readStatusAnswer(payload: unknown): Read<{ status: RpcStatus; activity: RpcActivity[] }> {
  return read<{ status: RpcStatus; activity: RpcActivity[] }>(
    z.object({ status: incomingStatus, activity: z.array(incomingActivity) }),
    payload,
  );
}
