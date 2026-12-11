import { Rpc } from '@opencode/plugin/rpc';
import { z } from 'zod';

// The RPC contract between the server part and the TUI part, id `mastra-om`. Both parts load this
// module, so it must stay free of OpenTUI and `node:*` imports. The shared `Status` and `Activity`
// types in src/server/contracts.ts are derived from these schemas, so they cannot drift apart.

const sessionInput = z.strictObject({ sessionID: z.string().min(1) });

/**
 * Lowest observation threshold the plugin accepts. The engine refuses a `messageTokens` at or
 * below the preset's absolute `observation.bufferActivation` of 2,000, so the floor keeps a margin
 * above it. The context-window guard clamps to this value too.
 */
export const MIN_MESSAGE_TOKENS = 5_000;
/** Lowest reflection threshold the plugin accepts. */
export const MIN_OBSERVATION_TOKENS = 1_000;
/** Highest value of either threshold. */
export const MAX_TOKENS = 1_000_000;

/** An observation threshold, shared by the plugin options and the `/memory` settings. */
export const messageTokensSchema = z.number().int().min(MIN_MESSAGE_TOKENS).max(MAX_TOKENS);
/** A reflection threshold, shared by the plugin options and the `/memory` settings. */
export const observationTokensSchema = z.number().int().min(MIN_OBSERVATION_TOKENS).max(MAX_TOKENS);

/**
 * Memory state of one session, as the footer and the `/memory` dialog show it.
 *
 * When the server part cannot run, the inert `status.get` answers with `managed: false`, the
 * `reason` the inert path was given (`invalid-options` or `error`) and the human-readable message
 * in `lastError.message`. The TUI reads the message from there.
 */
export const statusSchema = z.strictObject({
  sessionID: z.string(),
  managed: z.boolean(),
  /**
   * Why memory is off for the session; unset while it is managed.
   * - `child`: a subagent or helper session, which gets no memory; nothing to do.
   * - `backlog`: the session had more history than one observation can take when the plugin
   *   first saw it; `/memory attach` observes it in batches.
   * - `disabled`: `enabled: false` in the plugin options; set it to true to turn memory on.
   * - `invalid-options`: the plugin options are wrong; `lastError.message` names the option to fix.
   * - `error`: the plugin failed internally (for example, its database did not open);
   *   `lastError.message` says what failed, and the server log has the details.
   */
  reason: z.enum(['child', 'backlog', 'disabled', 'invalid-options', 'error']).optional(),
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
  /**
   * What happened. `fork` is written when a session was forked, on the new session; its text says
   * whether the parent's memory was copied. It never raises a toast.
   */
  kind: z.enum(['activation', 'observation', 'reflection', 'failure', 'revert', 'fork']),
  text: z.string(),
  /**
   * The model role the entry concerns. Failure entries set it, so the UI can tell the user which
   * agent's model to change (`agents.observer.model` or `agents.reflector.model`).
   */
  role: z.enum(['observer', 'reflector']).optional(),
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
  messageTokens: messageTokensSchema,
  observationTokens: observationTokensSchema,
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
    /**
     * Only the given keys change; the result holds every effective value. Fails with `unavailable`
     * and the reason when the server part is off (invalid options, no database).
     */
    'settings.set': { input: settingsSchema.partial(), output: settingsViewSchema, errors: { unavailable } },
    /**
     * Starts observing a backlog session in batches and resolves once attaching has started. It
     * does not wait for the backlog to be observed, which can outlast the RPC request timeout.
     * Progress arrives through `status.attach`, the outcome through `status.lastError` and activity
     * entries. Fails with `unavailable` and the reason when the server part is off or backlog
     * attach is not supported.
     */
    attach: { input: sessionInput, output: z.strictObject({}), errors: { unavailable } },
    /**
     * Removes the session's observations and mirrored messages. Fails with `unavailable` and the
     * reason when the server part is off.
     */
    clear: { input: sessionInput, output: z.strictObject({}), errors: { unavailable } },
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
