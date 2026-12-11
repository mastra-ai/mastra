import type { ObservationalMemoryConfig } from '@mastra/memory/processors';
import { z } from 'zod';
import { messageTokensSchema, observationTokensSchema } from './rpc.js';

/**
 * Plugin options from `opencode.json`. Models are not options: they come from the `observer` and
 * `reflector` agents. Unknown keys fail, so a typo names the field instead of being ignored.
 */
export const optionsSchema = z
  .strictObject({
    /** Turns memory off for every session without removing the plugin. */
    enabled: z.boolean().default(true),
    observation: z
      .strictObject({
        /** Unobserved message tokens that trigger an observation. */
        messageTokens: messageTokensSchema.default(60_000),
      })
      .default({ messageTokens: 60_000 }),
    reflection: z
      .strictObject({
        /** Observation tokens that trigger a reflection. */
        observationTokens: observationTokensSchema.default(40_000),
      })
      .default({ observationTokens: 40_000 }),
  })
  .default({ enabled: true, observation: { messageTokens: 60_000 }, reflection: { observationTokens: 40_000 } });

export type Options = z.output<typeof optionsSchema>;

/** Parses plugin options. Throws a zod error naming the bad field. */
export function parseOptions(input: unknown): Options {
  return optionsSchema.parse(input ?? undefined);
}

/** Article and noun for a zod type name, for "must be a number" style messages. */
const TYPE_NAMES: Record<string, string> = {
  number: 'a number',
  int: 'a whole number',
  boolean: 'true or false',
  object: 'an object',
  string: 'a string',
  array: 'a list',
};

/** A number with thousands separators, as users write token counts. */
function formatNumber(value: number | bigint): string {
  return Number(value).toLocaleString('en-US');
}

/**
 * One readable sentence per invalid option, joined with "; ", for the log and the TUI. The option
 * path comes first so the user can find it in `opencode.json`.
 */
export function describeOptionsError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const where = issue.path.map(String).join('.');
      const subject = where === '' ? 'The options' : where;
      switch (issue.code) {
        case 'unrecognized_keys':
          return issue.keys.map((name) => `Unknown option "${where === '' ? name : `${where}.${name}`}"`).join('; ');
        case 'too_small':
          return `${subject} must be ${issue.inclusive ? 'at least' : 'more than'} ${formatNumber(issue.minimum as number)}`;
        case 'too_big':
          return `${subject} must be ${issue.inclusive ? 'at most' : 'less than'} ${formatNumber(issue.maximum as number)}`;
        case 'invalid_type':
          return `${subject} must be ${TYPE_NAMES[issue.expected] ?? issue.expected}`;
        default:
          return `${subject}: ${issue.message}`;
      }
    })
    .join('; ');
}

/**
 * The two values that fix an engine's behaviour at construction. A session's effective values
 * come from the options, then the `/memory` settings, then the context-window guard.
 */
export interface Thresholds {
  messageTokens: number;
  observationTokens: number;
}

/** The thresholds the options ask for, before settings and the guard. */
export function optionThresholds(options: Options): Thresholds {
  return {
    messageTokens: options.observation.messageTokens,
    observationTokens: options.reflection.observationTokens,
  };
}

type ObservationPreset = Omit<NonNullable<ObservationalMemoryConfig['observation']>, 'model' | 'messageTokens'>;
type ReflectionPreset = Omit<NonNullable<ObservationalMemoryConfig['reflection']>, 'model' | 'observationTokens'>;

/**
 * Engine settings copied from Mastra Code (mastracode/sdk/src/agents/memory.ts), thread scope
 * only. Differences, with the OpenCode source each relies on:
 * - `blockAfter` is 1.5 because 2 x 60k of raw messages plus observations, system and tools
 *   passes OpenCode's compaction ceiling on a 200k-window model (`calculateCeiling` in
 *   packages/core/src/session/compaction.ts);
 * - `failurePolicy` is `continue` for both roles because a hook callback's failure propagates out
 *   of the hook trigger and fails the execution (packages/core/src/plugin/hooks.ts);
 * - the thread title is off because OpenCode titles sessions with its own `title` agent
 *   (packages/core/src/session/title.ts);
 * - attachments stay out of the Observer until the model shim sends file parts.
 */
export const PRESET = {
  scope: 'thread',
  liveDateHints: false,
  retrieval: false,
  activateAfterIdle: { default: 'auto', anthropic: '1h' },
  activateOnProviderChange: true,
  observation: {
    bufferTokens: 0.2,
    bufferActivation: 2_000,
    blockAfter: 1.5,
    previousObserverTokens: 1_000,
    observeReasoning: false,
    observeAttachments: false,
    failurePolicy: 'continue',
    threadTitle: false,
  },
  reflection: {
    bufferActivation: 0.5,
    blockAfter: 1.1,
    failurePolicy: 'continue',
  },
} as const satisfies Pick<
  ObservationalMemoryConfig,
  'scope' | 'liveDateHints' | 'retrieval' | 'activateAfterIdle' | 'activateOnProviderChange'
> & { observation: ObservationPreset; reflection: ReflectionPreset };
