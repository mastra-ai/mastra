import { Rpc } from '@opencode/plugin/rpc';
import { z } from 'zod';

// The RPC contract between the server part and the TUI part, id `mastra-om`. Both parts load this
// module, so it must stay free of OpenTUI and `node:*` imports. The shared `Status` and `Activity`
// types in src/server/contracts.ts are derived from these schemas, so they cannot drift apart.

const sessionInput = z.strictObject({ sessionID: z.string().min(1) });
const tokens = z.number().int().min(1_000).max(1_000_000);

/** Memory state of one session, as the footer and the `/memory` dialog show it. */
export const statusSchema = z.strictObject({
  sessionID: z.string(),
  managed: z.boolean(),
  /** Why memory is off for the session; unset while it is managed. */
  reason: z.enum(['child', 'backlog', 'disabled', 'invalid-options']).optional(),
  phase: z.enum(['idle', 'buffering', 'observing', 'reflecting']),
  /** Unobserved message tokens. */
  pendingTokens: z.number(),
  /** Effective observation threshold, after settings and the context-window guard. */
  messageThreshold: z.number(),
  /** Tokens of the active observations. */
  observationTokens: z.number(),
  /** Effective reflection threshold. */
  observationThreshold: z.number(),
  bufferedChunks: z.number(),
  /** Resolved `provider/model` of each role, or an empty string before the first resolution. */
  models: z.strictObject({ observer: z.string(), reflector: z.string() }),
  /** Progress of a running `/memory attach`. */
  attach: z.strictObject({ done: z.number(), total: z.number() }).optional(),
  lastError: z.strictObject({ message: z.string(), at: z.number() }).optional(),
});

/** One entry of the sidebar's memory history. */
export const activitySchema = z.strictObject({
  at: z.number(),
  kind: z.enum(['activation', 'observation', 'reflection', 'failure', 'revert']),
  text: z.string(),
});

/** An activity entry as the `activity` event carries it. */
export const sessionActivitySchema = activitySchema.extend({ sessionID: z.string() });

/** The session's observation record, for `/memory view`. Empty when nothing was observed yet. */
export const observationsSchema = z.strictObject({
  sessionID: z.string(),
  /** Active observations as the model sees them; unset when there are none. */
  observations: z.string().optional(),
  currentTask: z.string().optional(),
  suggestedResponse: z.string().optional(),
  observationTokens: z.number(),
  /** Reflection generation of the record; 0 before the first reflection. */
  generation: z.number(),
  /** When the observations last changed, in epoch milliseconds. */
  updatedAt: z.number().optional(),
});

/** Threshold overrides from the `/memory` dialog, layered over the plugin options. */
export const settingsSchema = z.strictObject({
  messageTokens: tokens,
  observationTokens: tokens,
});

/** The effective settings and the option values the dialog resets to. */
export const settingsViewSchema = z.strictObject({
  values: settingsSchema,
  defaults: settingsSchema,
});

const unavailable = z.strictObject({ reason: z.string() });

export const MastraOm = Rpc.define({
  id: 'mastra-om',
  methods: {
    /** Recent activity comes with the status, oldest first, so the sidebar can draw on mount. */
    'status.get': {
      input: sessionInput,
      output: z.strictObject({ status: statusSchema, activity: z.array(activitySchema) }),
    },
    'observations.get': { input: sessionInput, output: observationsSchema },
    'settings.get': { input: z.strictObject({}), output: settingsViewSchema },
    /** Only the given keys change; the result holds every effective value. */
    'settings.set': { input: settingsSchema.partial(), output: settingsViewSchema },
    /** Observes a backlog session in batches; progress arrives through `status.changed`. */
    attach: { input: sessionInput, output: z.strictObject({}), errors: { unavailable } },
    /** Removes the session's observations and mirrored messages. */
    clear: { input: sessionInput, output: z.strictObject({}) },
  },
  events: {
    'status.changed': { schema: z.strictObject({ status: statusSchema }) },
    activity: { schema: sessionActivitySchema },
  },
});

export type MastraOmRpc = typeof MastraOm;
export type RpcStatus = z.output<typeof statusSchema>;
export type RpcActivity = z.output<typeof activitySchema>;
export type RpcSessionActivity = z.output<typeof sessionActivitySchema>;
export type Observations = z.output<typeof observationsSchema>;
export type Settings = z.output<typeof settingsSchema>;
export type SettingsView = z.output<typeof settingsViewSchema>;
