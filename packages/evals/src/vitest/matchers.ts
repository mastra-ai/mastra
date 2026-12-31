import type { EvalVerdict, RunEvalsResult } from '@mastra/core/evals';
import { expect } from 'vitest';

/**
 * Custom Vitest matchers operating on a `RunEvalsResult` (the return value of
 * `runEvals`). Registered via `registerEvalMatchers()` or by adding
 * `@mastra/evals/vitest/setup` to `setupFiles`.
 */
export interface EvalMatchers<R = unknown> {
  /** Asserts the run's verdict (`passed`, `scored`, or `failed`). */
  toHaveVerdict(verdict: EvalVerdict): R;
  /** Asserts the average score of a scorer is strictly above `min`. Supports dot-paths for categorized configs (e.g. `agent.my-scorer`). */
  toHaveScoreAbove(scorerName: string, min: number): R;
  /** Asserts the average score of a scorer is strictly below `max`. Supports dot-paths for categorized configs (e.g. `agent.my-scorer`). */
  toHaveScoreBelow(scorerName: string, max: number): R;
  /** Asserts that all gates passed. Throws when there are no gate results, even under `.not`. */
  toPassGates(): R;
  /** Asserts that all scorer thresholds passed. Throws when there are no threshold results, even under `.not`. */
  toPassThresholds(): R;
}

// Vitest's `Assertion`/`Matchers` type parameters differ between majors (v3/v4 `<T>`, v5 `<R, T>`),
// and augmentations must repeat them exactly, so one declaration can't target all versions.
// `Chai.Assertion` is identical across Vitest 3–5, and Vitest maps its function members onto
// `Assertion` (including `.not`, `.resolves`/`.rejects` and `expect.soft`).
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Chai {
    interface Assertion extends EvalMatchers<void> {}
  }
}

declare module 'vitest' {
  interface AsymmetricMatchersContaining extends EvalMatchers {}
}

function isRunEvalsResult(value: unknown): value is RunEvalsResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    'scores' in value &&
    'summary' in value &&
    typeof (value as RunEvalsResult).scores === 'object' &&
    (value as RunEvalsResult).scores !== null
  );
}

// Invalid setup throws instead of returning `pass: false`, because `.not` would turn
// `pass: false` into a pass (same as Vitest's built-in matchers for invalid input).
function invalidReceived(matcherName: string, received: unknown): never {
  throw new TypeError(
    `${matcherName} expected a RunEvalsResult (the return value of runEvals), received: ${JSON.stringify(received)}`,
  );
}

function flattenScores(scores: Record<string, any>, prefix = ''): Array<[path: string, score: number]> {
  const entries: Array<[string, number]> = [];
  for (const [key, value] of Object.entries(scores)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'number') {
      entries.push([path, value]);
    } else if (value && typeof value === 'object') {
      entries.push(...flattenScores(value, path));
    }
  }
  return entries;
}

// Matches the full path, so scorer ids that contain dots (`judge-gpt-4.1`, `agent.judge-gpt-4.1`) resolve.
function lookupScore(scores: Record<string, any>, scorerName: string): number {
  const entries = flattenScores(scores);
  const matches = entries.filter(([path]) => path === scorerName);
  if (matches.length === 0) {
    throw new Error(
      `scorer "${scorerName}" not found in result. Available scorers: ${entries.map(([path]) => path).join(', ') || '(none)'}`,
    );
  }
  if (matches.length > 1) {
    throw new Error(`scorer path "${scorerName}" matches ${matches.length} scores; rename a step or scorer id`);
  }
  return matches[0]![1];
}

export const evalMatchers = {
  toHaveVerdict(received: unknown, verdict: EvalVerdict) {
    if (!isRunEvalsResult(received)) return invalidReceived('toHaveVerdict', received);
    const actual = received.verdict;
    if (actual === undefined) {
      throw new Error(
        `expected verdict "${verdict}", got no verdict (no gates or thresholds were configured, or every run was not scorable)`,
      );
    }
    return {
      pass: actual === verdict,
      message: () =>
        actual === verdict
          ? `expected verdict not to be "${verdict}"`
          : `expected verdict "${verdict}", got "${actual}"`,
    };
  },

  toHaveScoreAbove(received: unknown, scorerName: string, min: number) {
    if (!isRunEvalsResult(received)) return invalidReceived('toHaveScoreAbove', received);
    const score = lookupScore(received.scores, scorerName);
    return {
      pass: score > min,
      message: () =>
        score > min
          ? `expected score of "${scorerName}" (${score}) not to be above ${min}`
          : `expected score of "${scorerName}" (${score}) to be above ${min}`,
    };
  },

  toHaveScoreBelow(received: unknown, scorerName: string, max: number) {
    if (!isRunEvalsResult(received)) return invalidReceived('toHaveScoreBelow', received);
    const score = lookupScore(received.scores, scorerName);
    return {
      pass: score < max,
      message: () =>
        score < max
          ? `expected score of "${scorerName}" (${score}) not to be below ${max}`
          : `expected score of "${scorerName}" (${score}) to be below ${max}`,
    };
  },

  toPassGates(received: unknown) {
    if (!isRunEvalsResult(received)) return invalidReceived('toPassGates', received);
    const gates = [
      ...(received.gateResults ?? []),
      ...(received.turnResults ?? []).flatMap(
        turn => turn.gateResults?.map(g => ({ ...g, id: `turn ${turn.index} ${g.id}` })) ?? [],
      ),
    ];
    if (gates.length === 0) {
      throw new Error('no gate results: no gates were configured on this eval run, or every gate run was not scorable');
    }
    const failed = gates.filter(g => !g.passed);
    return {
      pass: failed.length === 0,
      message: () =>
        failed.length === 0
          ? `expected at least one gate to fail, but all ${gates.length} passed`
          : `expected all gates to pass, but ${failed.length} failed:\n${failed.map(g => `  ✗ ${g.id} (score: ${g.score})`).join('\n')}`,
    };
  },

  toPassThresholds(received: unknown) {
    if (!isRunEvalsResult(received)) return invalidReceived('toPassThresholds', received);
    const thresholds = [
      ...(received.thresholdResults ?? []),
      ...(received.turnResults ?? []).flatMap(
        turn => turn.thresholdResults?.map(t => ({ ...t, id: `turn ${turn.index} ${t.id}` })) ?? [],
      ),
    ];
    if (thresholds.length === 0) {
      throw new Error(
        'no threshold results: no scorer thresholds were configured on this eval run, or every scorer run was not scorable',
      );
    }
    const failed = thresholds.filter(t => !t.passed);
    return {
      pass: failed.length === 0,
      message: () =>
        failed.length === 0
          ? `expected at least one threshold to fail, but all ${thresholds.length} passed`
          : `expected all thresholds to pass, but ${failed.length} failed:\n${failed
              .map(t => `  ✗ ${t.id} (average score: ${t.averageScore}, threshold: ${JSON.stringify(t.threshold)})`)
              .join('\n')}`,
    };
  },
};

/** Registers the Mastra eval matchers on Vitest's `expect`. */
export function registerEvalMatchers() {
  expect.extend(evalMatchers);
}
