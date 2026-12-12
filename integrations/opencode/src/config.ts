import type { ObservationalMemoryConfig } from '@mastra/memory/processors';
import { z } from 'zod';
import { messageTokensSchema, observationTokensSchema } from './rpc.js';
import * as texts from './texts.js';

/** Mastra Code's 30,000 and 40,000 (mastracode/sdk/src/constants.ts) on a 200,000-token window. */
const DEFAULT_RATIOS = { messageTokens: 0.15, observationTokens: 0.2 } as const;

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
        /** Unobserved message tokens that trigger an observation; below 1, a share of the model's window. */
        messageTokens: messageTokensSchema.default(DEFAULT_RATIOS.messageTokens),
      })
      .default({ messageTokens: DEFAULT_RATIOS.messageTokens }),
    reflection: z
      .strictObject({
        /** Observation tokens that trigger a reflection; below 1, a share of the model's window. */
        observationTokens: observationTokensSchema.default(DEFAULT_RATIOS.observationTokens),
      })
      .default({ observationTokens: DEFAULT_RATIOS.observationTokens }),
  })
  .default({
    enabled: true,
    recall: true,
    observation: { messageTokens: DEFAULT_RATIOS.messageTokens },
    reflection: { observationTokens: DEFAULT_RATIOS.observationTokens },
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
      const subject = where === '' ? texts.OPTIONS_SUBJECT : where;
      switch (issue.code) {
        case 'unrecognized_keys':
          return issue.keys.map(name => texts.unknownOption(where === '' ? name : `${where}.${name}`)).join('; ');
        case 'too_small': {
          const bound = issue.inclusive ? texts.BOUNDS.atLeast : texts.BOUNDS.moreThan;
          return texts.mustBe(subject, bound, formatNumber(issue.minimum as number));
        }
        case 'too_big': {
          const bound = issue.inclusive ? texts.BOUNDS.atMost : texts.BOUNDS.lessThan;
          return texts.mustBe(subject, bound, formatNumber(issue.maximum as number));
        }
        case 'invalid_type':
          return texts.mustBeType(subject, texts.TYPE_NAMES[issue.expected] ?? issue.expected);
        default:
          return `${subject}: ${issue.message}`;
      }
    })
    .join('; ');
}

/**
 * Fixed per engine at construction; a session's come from options, then settings, then the guards.
 * Values below 1 are ratios of the session model's window until the guards turn them into tokens.
 */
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
    blockAfter: 2,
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
