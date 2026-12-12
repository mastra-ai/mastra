import type { ObservationalMemoryConfig } from '@mastra/memory/processors';
import { z } from 'zod';
import { messageTokensSchema, observationTokensSchema } from './rpc.js';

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

const TYPE_NAMES: Record<string, string> = {
  number: 'a number',
  int: 'a whole number',
  boolean: 'true or false',
  object: 'an object',
  string: 'a string',
  array: 'a list',
};

function formatNumber(value: number | bigint): string {
  return Number(value).toLocaleString('en-US');
}

/** One sentence per invalid option, path first, joined with "; ". */
export function describeOptionsError(error: z.ZodError): string {
  return error.issues
    .map(issue => {
      const where = issue.path.map(String).join('.');
      const subject = where === '' ? 'The options' : where;
      switch (issue.code) {
        case 'unrecognized_keys':
          return issue.keys.map(name => `Unknown option "${where === '' ? name : `${where}.${name}`}"`).join('; ');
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
 * Mastra Code's preset (mastracode/sdk/src/agents/memory.ts), with these deviations:
 * - `blockAfter` 1.5: at 2, 120k raw plus observations passes OpenCode's compaction ceiling on a
 *   200k window (packages/core/src/session/compaction.ts `calculateCeiling`);
 * - `failurePolicy` `continue`: a hook failure fails the execution (packages/core/src/plugin/hooks.ts);
 * - no thread title: OpenCode titles sessions itself; no attachments until the model shim sends files;
 * - `retrieval` in thread scope: one session is one thread and resource; no vector search.
 */
export const PRESET = {
  scope: 'thread',
  liveDateHints: false,
  retrieval: { scope: 'thread' },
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
