import { describe, expectTypeOf, it } from 'vitest';
import { SamplingStrategyType } from './core';
import type { SamplingStrategy } from './core';

describe('SamplingStrategy', () => {
  it('accepts the string values shown in the docs', () => {
    expectTypeOf({ type: 'always' } as const).toMatchTypeOf<SamplingStrategy>();
    expectTypeOf({ type: 'never' } as const).toMatchTypeOf<SamplingStrategy>();
    expectTypeOf({ type: 'ratio', probability: 0.1 } as const).toMatchTypeOf<SamplingStrategy>();
    expectTypeOf({ type: 'custom', sampler: () => true } as const).toMatchTypeOf<SamplingStrategy>();
  });

  it('still accepts the enum members', () => {
    const ratio: SamplingStrategy = { type: SamplingStrategyType.RATIO, probability: 0.1 };
    const always: SamplingStrategy = { type: SamplingStrategyType.ALWAYS };
    expectTypeOf(ratio).toMatchTypeOf<SamplingStrategy>();
    expectTypeOf(always).toMatchTypeOf<SamplingStrategy>();
  });

  it('still rejects unknown types and a ratio without probability', () => {
    // @ts-expect-error - 'sometimes' is not a sampling strategy type
    const unknownType: SamplingStrategy = { type: 'sometimes' };
    // @ts-expect-error - a ratio strategy needs a probability
    const noProbability: SamplingStrategy = { type: 'ratio' };
    void unknownType;
    void noProbability;
  });
});
