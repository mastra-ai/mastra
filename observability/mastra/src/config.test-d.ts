import { expectTypeOf, test } from 'vitest';

import { SamplingStrategyType } from './config';
import type { SamplingStrategy } from './config';

test('accepts the documented string literal form', () => {
  expectTypeOf({ type: 'always' } as const).toExtend<SamplingStrategy>();
  expectTypeOf({ type: 'never' } as const).toExtend<SamplingStrategy>();
  expectTypeOf({ type: 'ratio', probability: 0.1 } as const).toExtend<SamplingStrategy>();
  expectTypeOf({ type: 'custom', sampler: () => true } as const).toExtend<SamplingStrategy>();

  const fromObjectLiteral: SamplingStrategy = { type: 'ratio', probability: 0.1 };
  void fromObjectLiteral;
});

test('still accepts SamplingStrategyType enum members', () => {
  const always: SamplingStrategy = { type: SamplingStrategyType.ALWAYS };
  const never: SamplingStrategy = { type: SamplingStrategyType.NEVER };
  const ratio: SamplingStrategy = { type: SamplingStrategyType.RATIO, probability: 0.1 };
  const custom: SamplingStrategy = { type: SamplingStrategyType.CUSTOM, sampler: () => true };
  expectTypeOf([always, never, ratio, custom]).toEqualTypeOf<SamplingStrategy[]>();
});

test('keeps the per-strategy fields required and narrows on type', () => {
  // @ts-expect-error ratio requires probability
  const missingProbability: SamplingStrategy = { type: 'ratio' };
  // @ts-expect-error custom requires sampler
  const missingSampler: SamplingStrategy = { type: 'custom' };
  // @ts-expect-error unknown strategy type
  const unknownType: SamplingStrategy = { type: 'bogus' };
  void [missingProbability, missingSampler, unknownType];

  expectTypeOf<Extract<SamplingStrategy, { type: 'ratio' }>['probability']>().toEqualTypeOf<number>();

  const strategy = {} as SamplingStrategy;
  if (strategy.type === SamplingStrategyType.RATIO) {
    expectTypeOf(strategy.probability).toEqualTypeOf<number>();
  }
});
