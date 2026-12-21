import { describe, expectTypeOf, it } from 'vitest';
import type { ObservabilityInstanceConfig, ResolvedSamplingStrategy } from './config';
import { SamplingStrategyType, resolveSamplingStrategy } from './config';
import { Observability } from './default';

describe('sampling config types', () => {
  it('accepts the string sampling type from the docs', () => {
    void new Observability({
      configs: {
        '10_percent': {
          serviceName: 'my-service',
          sampling: { type: 'ratio', probability: 0.1 },
        },
      },
    });

    const config: ObservabilityInstanceConfig = {
      name: 'default',
      serviceName: 'my-service',
      sampling: { type: SamplingStrategyType.RATIO, probability: 0.1 },
    };
    void config;
  });

  it('resolves to the enum form', () => {
    expectTypeOf(resolveSamplingStrategy({ type: 'never' })).toEqualTypeOf<ResolvedSamplingStrategy>();
  });
});
