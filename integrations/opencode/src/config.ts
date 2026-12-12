import type { ObservationalMemoryConfig } from '@mastra/memory/processors';
import { z } from 'zod';
import { messageTokensSchema, observationTokensSchema } from './rpc.js';
import { BOUNDS, OPTIONS_SUBJECT, TYPE_NAMES, invalidOption, mustBe, mustBeType, unknownOption } from './texts.js';

/**
 * Plugin options from `opencode.json`. Models come from the `observer` and `reflector` agents.
 * Unknown keys fail, so a typo names the field.
 */
export const optionsSchema = z
  .strictObject({
    /** Turns memory off for every session without removing the plugin. */
    enabled: z.boolean().default(true),
    /** Gives the model the `recall` tool, to read the messages behind its observations. */
    recall: z.boolean().default(true),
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
  .default({
    enabled: true,
    recall: true,
    observation: { messageTokens: 60_000 },
    reflection: { observationTokens: 40_000 },
  });

export type Options = z.output<typeof optionsSchema>;

export function parseOptions(input: unknown): Options {
  return optionsSchema.parse(input ?? undefined);
}

function formatNumber(value: number | bigint): string {
  return Number(value).toLocaleString('en-US');
}

/** One sentence per invalid option, path first, joined with "; ". */
export function describeOptionsError(error: z.ZodError): string {
  return error.issues
    .map(issue => {
      const where = issue.path.map(String).join('.');
      const subject = where === '' ? OPTIONS_SUBJECT : where;
      switch (issue.code) {
        case 'unrecognized_keys':
          return issue.keys.map(name => unknownOption(where === '' ? name : `${where}.${name}`)).join('; ');
        case 'too_small': {
          const bound = issue.inclusive ? BOUNDS.atLeast : BOUNDS.moreThan;
          return mustBe(subject, bound, formatNumber(issue.minimum as number));
        }
        case 'too_big': {
          const bound = issue.inclusive ? BOUNDS.atMost : BOUNDS.lessThan;
          return mustBe(subject, bound, formatNumber(issue.maximum as number));
        }
        case 'invalid_type':
          return mustBeType(subject, TYPE_NAMES[issue.expected] ?? issue.expected);
        default:
          return invalidOption(subject, issue.message);
      }
    })
    .join('; ');
}

/** Fixed per engine at construction; a session's come from options, then settings, then the guard. */
export interface Thresholds {
  messageTokens: number;
  observationTokens: number;
}

export function optionThresholds(options: Options): Thresholds {
  return {
    messageTokens: options.observation.messageTokens,
    observationTokens: options.reflection.observationTokens,
  };
}

type ObservationPreset = Omit<NonNullable<ObservationalMemoryConfig['observation']>, 'model' | 'messageTokens'>;
type ReflectionPreset = Omit<NonNullable<ObservationalMemoryConfig['reflection']>, 'model' | 'observationTokens'>;

/**
 * Mastra Code's preset (mastracode/sdk/src/agents/memory.ts, checked by `config.test.ts`) less the
 * engine's defaults, with these deviations:
 * - `blockAfter` 1.5: at 2, 120k raw plus observations passes OpenCode's compaction ceiling on a
 *   200k window (packages/core/src/session/compaction.ts `calculateCeiling`);
 * - `failurePolicy` `continue`: a hook failure fails the execution (packages/core/src/plugin/hooks.ts);
 * - no thread title: OpenCode titles sessions itself; no attachments until the model shim sends files;
 * - `retrieval` in thread scope: one session is one thread and resource; no vector search.
 */
export const PRESET = {
  liveDateHints: false,
  retrieval: { scope: 'thread' },
  activateAfterIdle: { default: 'auto', anthropic: '1h' },
  activateOnProviderChange: true,
  observation: {
    bufferActivation: 2_000,
    blockAfter: 1.5,
    previousObserverTokens: 1_000,
    observeReasoning: false,
    observeAttachments: false,
    failurePolicy: 'continue',
    threadTitle: false,
  },
  reflection: {
    blockAfter: 1.1,
    failurePolicy: 'continue',
  },
} as const satisfies Pick<
  ObservationalMemoryConfig,
  'liveDateHints' | 'retrieval' | 'activateAfterIdle' | 'activateOnProviderChange'
> & { observation: ObservationPreset; reflection: ReflectionPreset };
