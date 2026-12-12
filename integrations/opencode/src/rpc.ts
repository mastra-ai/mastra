import { Rpc } from '@opencode/plugin/rpc';
import { z } from 'zod';

// Contract between the server and the TUI, id `mastra-om`. No OpenTUI or `node:*` imports.

const sessionInput = z.strictObject({ sessionID: z.string().min(1) });

/** The engine refuses `messageTokens` at or below the preset's `bufferActivation` of 2,000. */
export const MIN_MESSAGE_TOKENS = 5_000;
export const MIN_OBSERVATION_TOKENS = 1_000;
export const MAX_TOKENS = 1_000_000;

export const messageTokensSchema = z.number().int().min(MIN_MESSAGE_TOKENS).max(MAX_TOKENS);
export const observationTokensSchema = z.number().int().min(MIN_OBSERVATION_TOKENS).max(MAX_TOKENS);

/**
 * Memory state of one session. When the server part cannot run, `status.get` answers
 * `managed: false`, `reason` `invalid-options` or `error`, and the message in `lastError.message`.
 */
export const statusSchema = z.strictObject({
  sessionID: z.string(),
  managed: z.boolean(),
  /**
   * Why memory is off; unset while managed. `child`: subagent or helper session. `backlog`: too
   * much history when first seen; `/memory attach` observes it. `disabled`: `enabled: false`.
   * `invalid-options` and `error`: `lastError.message` names the option or what failed.
   */
  reason: z.enum(['child', 'backlog', 'disabled', 'invalid-options', 'error']).optional(),
  phase: z.enum(['idle', 'buffering', 'observing', 'reflecting']),
  /** Unobserved message tokens. */
  pendingTokens: z.number(),
  /** Effective observation threshold, after settings and the context-window guard. */
  messageThreshold: z.number(),
  observationTokens: z.number(),
  /** Effective reflection threshold. */
  observationThreshold: z.number(),
  bufferedChunks: z.number(),
  /** `provider/model` per role; empty before the first resolution. */
  models: z.strictObject({ observer: z.string(), reflector: z.string() }),
  /** Progress of a running `/memory attach`. */
  attach: z.strictObject({ done: z.number(), total: z.number() }).optional(),
  lastError: z.strictObject({ message: z.string(), at: z.number() }).optional(),
});

// Agent ids share OpenCode's global namespace, so they carry a prefix; users set models under them.
export const AGENT_IDS = { observer: 'mastra-observer', reflector: 'mastra-reflector' } as const;

export const activitySchema = z.strictObject({
  at: z.number(),
  /** `fork` is written on the new session and never raises a toast. */
  kind: z.enum(['activation', 'observation', 'reflection', 'failure', 'revert', 'fork']),
  text: z.string(),
  /** Set on failures, so the UI can name the role's model setting. */
  role: z.enum(['observer', 'reflector']).optional(),
});

export const sessionActivitySchema = activitySchema.extend({ sessionID: z.string() });

/** For `/memory view`; empty when nothing was observed yet. */
export const observationsSchema = z.strictObject({
  sessionID: z.string(),
  observations: z.string().optional(),
  currentTask: z.string().optional(),
  suggestedResponse: z.string().optional(),
  observationTokens: z.number(),
  /** 0 before the first reflection. */
  generation: z.number(),
  /** Epoch milliseconds. */
  updatedAt: z.number().optional(),
});

/** `/memory` overrides, layered over the plugin options. */
export const settingsSchema = z.strictObject({
  messageTokens: messageTokensSchema,
  observationTokens: observationTokensSchema,
});

/** `defaults` are the option values a reset goes back to. */
export const settingsViewSchema = z.strictObject({
  values: settingsSchema,
  defaults: settingsSchema,
});

const unavailable = z.strictObject({ reason: z.string() });

export const MastraOm = Rpc.define({
  id: 'mastra-om',
  methods: {
    /** Activity is oldest first. */
    'status.get': {
      input: sessionInput,
      output: z.strictObject({ status: statusSchema, activity: z.array(activitySchema) }),
    },
    'observations.get': { input: sessionInput, output: observationsSchema },
    'settings.get': { input: z.strictObject({}), output: settingsViewSchema },
    /** Only the given keys change. `unavailable` when the server part is off. */
    'settings.set': { input: settingsSchema.partial(), output: settingsViewSchema, errors: { unavailable } },
    /**
     * Resolves once attaching has started; progress through `status.attach`, the outcome through
     * `status.lastError` and activity. `unavailable` when off or when attach is not possible.
     */
    attach: { input: sessionInput, output: z.strictObject({}), errors: { unavailable } },
    /** Removes observations and mirrored messages. `unavailable` when the server part is off. */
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
