import {
  MAX_TOKENS,
  MIN_MESSAGE_TOKENS,
  MIN_OBSERVATION_TOKENS,
  messageTokensSchema,
  observationTokensSchema,
} from '../rpc.js';
import type { Settings } from '../rpc.js';
import { formatThreshold } from './format.js';

// The two editable thresholds of the `/memory` dialog. Limits come from the RPC contract, so the
// dialog never offers a value the server rejects.

export type ThresholdKey = keyof Settings;

export interface ThresholdRow {
  readonly key: ThresholdKey;
  readonly title: string;
  readonly description: string;
}

/** Row order and labels, worded as in Mastra Code's `/om` settings. */
export const THRESHOLDS = [
  {
    key: 'messageTokens',
    title: 'Messages before observation',
    description: 'Unobserved message tokens that start an observation.',
  },
  {
    key: 'observationTokens',
    title: 'Observations before reflection',
    description: 'Observation tokens that start a reflection.',
  },
] as const satisfies readonly [ThresholdRow, ThresholdRow];

/** The row a key names; every key has one. */
export function thresholdRow(key: ThresholdKey): ThresholdRow {
  return THRESHOLDS.find(row => row.key === key) ?? THRESHOLDS[0];
}

/** How to type a value, for the prompt. Mastra Code reads bare numbers under 500 as thousands. */
export const THRESHOLD_INPUT_HINT = '60k or 60000; a bare number under 500 counts as thousands.';

const PRESETS: Record<ThresholdKey, readonly number[]> = {
  messageTokens: [10_000, 20_000, 30_000, 40_000, 60_000, 80_000, 100_000, 150_000],
  observationTokens: [10_000, 20_000, 30_000, 40_000, 60_000, 80_000, 100_000, 150_000],
};

const SCHEMAS = { messageTokens: messageTokensSchema, observationTokens: observationTokensSchema } as const;
const MINIMUM: Record<ThresholdKey, number> = {
  messageTokens: MIN_MESSAGE_TOKENS,
  observationTokens: MIN_OBSERVATION_TOKENS,
};

/** The smallest and largest value the server accepts for a threshold. */
export function thresholdBounds(key: ThresholdKey): { min: number; max: number } {
  return { min: MINIMUM[key], max: MAX_TOKENS };
}

/** A limit as the user reads it: 5000 -> "5k", 1000000 -> "1M". */
function formatLimit(tokens: number): string {
  return tokens >= 1_000_000 && tokens % 1_000_000 === 0 ? `${tokens / 1_000_000}M` : formatThreshold(tokens);
}

/**
 * The values left and right step through: the presets inside the bounds, plus the current value
 * and the option default, so neither disappears from the cycle.
 */
export function thresholdPresets(key: ThresholdKey, current: number, fallback: number): number[] {
  const { min, max } = thresholdBounds(key);
  const values = new Set([...PRESETS[key], current, fallback].filter(value => value >= min && value <= max));
  return [...values].sort((a, b) => a - b);
}

/**
 * The next preset in `direction` from `current`, stopping at both ends. A value outside the
 * bounds, such as one stored before the limits changed, moves to the nearest end whichever way
 * the user steps, so the first step always lands on a value the server accepts.
 */
export function stepThreshold(key: ThresholdKey, current: number, fallback: number, direction: 1 | -1): number {
  const { min, max } = thresholdBounds(key);
  const presets = thresholdPresets(key, current, fallback);
  if (current > max) return presets.at(-1) ?? max;
  if (current < min) return presets[0] ?? min;
  const index = presets.indexOf(current);
  return presets[Math.min(presets.length - 1, Math.max(0, index + direction))] ?? current;
}

/**
 * Reads a typed threshold. Accepts `60k`, `1.5k`, `60000` and `60,000`; a bare number under 500
 * means thousands, as in Mastra Code (mastracode/tui/src/tui/components/om-settings.ts), so `60`
 * is 60,000.
 */
export function parseThreshold(key: ThresholdKey, input: string): { value: number } | { error: string } {
  const { min, max } = thresholdBounds(key);
  const range = `Enter a value from ${formatLimit(min)} to ${formatLimit(max)}, such as 60k.`;
  const text = input.trim().toLowerCase().replace(/[,_\s]/g, '');
  const match = /^(\d+(?:\.\d+)?)(k?)$/.exec(text);
  if (match === null) return { error: range };
  const number = Number(match[1]);
  const value = Math.round(match[2] === 'k' || number < 500 ? number * 1000 : number);
  const parsed = SCHEMAS[key].safeParse(value);
  return parsed.success ? { value: parsed.data } : { error: range };
}
