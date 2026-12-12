import { z } from 'zod';
import { activitySchema, statusSchema } from '../rpc.js';
import type { RpcActivity, RpcSessionActivity, RpcStatus } from '../rpc.js';
import * as texts from '../texts.js';

// A UI may talk to a newer server part on another machine. The strict RPC schemas would reject a
// whole payload over one new enum value or key and freeze the footer or the pill, so unknown
// values map to fallbacks here.

function known<const T extends string, const F extends T | undefined>(values: readonly T[], fallback: F) {
  const list: readonly unknown[] = values;
  const isKnown = (value: unknown): value is T => list.includes(value);
  return z.unknown().transform((value): T | F => (isKnown(value) ? value : fallback));
}

const REASONS = statusSchema.shape.reason.unwrap().options;
const PHASES = statusSchema.shape.phase.options;
const KINDS = activitySchema.shape.kind.options;
const ROLES = activitySchema.shape.role.unwrap().options;

const incomingStatus = z.object({
  sessionID: z.string(),
  managed: z.boolean(),
  reason: known(REASONS, undefined).optional(),
  phase: known(PHASES, 'idle'),
  pendingTokens: z.number(),
  messageThreshold: z.number().optional(),
  observationTokens: z.number(),
  observationThreshold: z.number().optional(),
  bufferedChunks: z.number(),
  models: z.object({ observer: z.string(), reflector: z.string() }).optional(),
  attach: z.object({ done: z.number(), total: z.number() }).optional(),
  lastError: z.object({ message: z.string(), at: z.number() }).optional(),
});

// An unknown kind reads as an observation, which never toasts; an unknown role as absent.
const activityFields = z.object({
  at: z.number(),
  kind: known(KINDS, undefined),
  text: z.string(),
  role: known(ROLES, undefined).optional(),
});

function neutralKind<E extends z.output<typeof activityFields>>(entry: E) {
  return {
    ...entry,
    kind: entry.kind ?? 'observation',
    // The observation fallback text would misdescribe it.
    text: entry.kind === undefined && entry.text.trim() === '' ? texts.MEMORY_UPDATED : entry.text,
  };
}

const incomingActivity = activityFields.transform(neutralKind);
const incomingSessionActivity = activityFields.extend({ sessionID: z.string() }).transform(neutralKind);

export type Read<T> = { value: T } | { issue: z.core.$ZodIssue | undefined };

function read<T>(schema: z.ZodType<T, unknown>, payload: unknown): Read<T> {
  const parsed = schema.safeParse(payload);
  return parsed.success ? { value: parsed.data } : { issue: parsed.error.issues[0] };
}

export function readStatus(payload: unknown): Read<RpcStatus> {
  return read<RpcStatus>(incomingStatus, payload);
}

export function readSessionActivity(payload: unknown): Read<RpcSessionActivity> {
  return read<RpcSessionActivity>(incomingSessionActivity, payload);
}

export function readStatusAnswer(payload: unknown): Read<{ status: RpcStatus; activity: RpcActivity[] }> {
  return read<{ status: RpcStatus; activity: RpcActivity[] }>(
    z.object({ status: incomingStatus, activity: z.array(incomingActivity) }),
    payload,
  );
}
