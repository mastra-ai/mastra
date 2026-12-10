import {
  MAX_TOKENS,
  MIN_MESSAGE_TOKENS,
  MIN_OBSERVATION_TOKENS,
  messageTokensSchema,
  observationTokensSchema,
} from '../rpc.js';
import type { Settings } from '../rpc.js';
import { formatThreshold } from './format.js';

// The two editable thresholds of the `/memory` dialog. Limits come from the RPC schema, so the
// dialog never offers a value the server rejects.

export type ThresholdKey = keyof Settings;

/** Row order and labels, worded as in Mastra Code's `/om` settings. */
export const THRESHOLDS: readonly { key: ThresholdKey; title: string; description: string }[] = [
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
];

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

/**
 * The values left and right step through: the presets inside the bounds, plus the current value
 * and the option default, so neither disappears from the cycle.
 */
export function thresholdPresets(key: ThresholdKey, current: number, fallback: number): number[] {
  const { min, max } = thresholdBounds(key);
  const values = new Set([...PRESETS[key], current, fallback].filter(value => value >= min && value <= max));
  return [...values].sort((a, b) => a - b);
}

/** The next preset in `direction` from `current`, stopping at both ends. */
export function stepThreshold(key: ThresholdKey, current: number, fallback: number, direction: 1 | -1): number {
  const presets = thresholdPresets(key, current, fallback);
  const index = presets.indexOf(current);
  // `current` outside the bounds is not in the list; start from the nearest end.
  if (index === -1) return direction === 1 ? (presets[0] ?? current) : (presets.at(-1) ?? current);
  return presets[Math.min(presets.length - 1, Math.max(0, index + direction))] ?? current;
}

/**
 * Reads a typed threshold. Accepts `60k`, `1.5k`, `60000` and `60,000`; a bare number under 1000
 * means thousands, as in Mastra Code, so `60` is 60,000.
 */
export function parseThreshold(key: ThresholdKey, input: string): { value: number } | { error: string } {
  const { min, max } = thresholdBounds(key);
  const range = `Enter a value from ${formatThreshold(min)} to ${formatThreshold(max)}, such as 60k.`;
  const text = input.trim().toLowerCase().replace(/[,_\s]/g, '');
  const match = /^(\d+(?:\.\d+)?)(k?)$/.exec(text);
  if (match === null) return { error: range };
  const number = Number(match[1]);
  const value = Math.round(match[2] === 'k' || number < 1000 ? number * 1000 : number);
  const parsed = SCHEMAS[key].safeParse(value);
  return parsed.success ? { value: parsed.data } : { error: range };
}
