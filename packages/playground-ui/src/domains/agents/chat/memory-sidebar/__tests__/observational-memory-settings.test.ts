import { describe, expect, it } from 'vitest';
import { getObservationalMemorySettings } from '../lib/observational-memory-settings';
import { observationalMemoryRecord } from './fixtures/observational-memory';
import type { ObservationalMemoryConfig } from './fixtures/observational-memory';

const routing = [
  { upTo: 10_000, model: 'openai/gpt-4o-mini' },
  { upTo: 100_000, model: 'openai/gpt-4o' },
];

describe('getObservationalMemorySettings', () => {
  it('names no model and no routing when nothing is configured', () => {
    expect(getObservationalMemorySettings({ record: undefined, agentConfig: undefined })).toEqual({
      observer: { model: undefined, routing: undefined, baseThreshold: undefined },
      reflector: { model: undefined, routing: undefined, baseThreshold: undefined },
      totalBudget: 0,
    });
  });

  it('prefers the models stored on the record over the agent configuration', () => {
    const settings = getObservationalMemorySettings({
      record: observationalMemoryRecord({
        observationModel: 'record/observer',
        reflection: { model: 'record/reflector' },
      }),
      agentConfig: { enabled: true, observationModel: 'agent/observer', reflectionModel: 'agent/reflector' },
    });

    expect(settings.observer.model).toBe('record/observer');
    expect(settings.reflector.model).toBe('record/reflector');
  });

  it('falls back to the agent configuration, its shared model, then its per-role model', () => {
    const sharedModel = { enabled: true, model: 'agent/shared', reflection: { model: 'agent/reflector' } };
    const perRole = { enabled: true, observation: { model: 'agent/observer' } };

    expect(getObservationalMemorySettings({ record: undefined, agentConfig: sharedModel }).observer.model).toBe(
      'agent/shared',
    );
    expect(getObservationalMemorySettings({ record: undefined, agentConfig: sharedModel }).reflector.model).toBe(
      'agent/shared',
    );
    expect(getObservationalMemorySettings({ record: undefined, agentConfig: perRole }).observer.model).toBe(
      'agent/observer',
    );
  });

  it('labels a routed role without a fixed model as tiered', () => {
    const agentConfig: ObservationalMemoryConfig = {
      enabled: true,
      observationModelRouting: routing,
      reflectionModelRouting: routing,
    };

    expect(getObservationalMemorySettings({ record: undefined, agentConfig })).toMatchObject({
      observer: { model: 'Auto (tiered)', routing },
      reflector: { model: 'Auto (tiered)', routing },
    });
  });

  it('reads the routing stored on the record before the agent routing', () => {
    const recordRouting = [{ upTo: 5_000, model: 'record/small' }];
    const settings = getObservationalMemorySettings({
      record: observationalMemoryRecord({ observation: { routing: recordRouting } }),
      agentConfig: { enabled: true, observationModelRouting: routing },
    });

    expect(settings.observer.routing).toEqual(recordRouting);
  });

  it('ignores routing that is not a list of token limits and models', () => {
    const settings = getObservationalMemorySettings({
      record: observationalMemoryRecord({ observationModelRouting: [{ upTo: 'many', model: 7 }] }),
      agentConfig: undefined,
    });

    expect(settings.observer.routing).toBeUndefined();
  });

  it('shares an adaptive budget between messages and observations', () => {
    const settings = getObservationalMemorySettings({
      record: undefined,
      agentConfig: {
        enabled: true,
        messageTokens: { min: 10_000, max: 50_000 },
        observationTokens: { min: 20_000, max: 60_000 },
      },
    });

    expect(settings.totalBudget).toBe(50_000);
    expect(settings.observer.baseThreshold).toBe(10_000);
    expect(settings.reflector.baseThreshold).toBe(20_000);
  });

  it('defaults the adaptive observation threshold when only messages are adaptive', () => {
    const settings = getObservationalMemorySettings({
      record: undefined,
      agentConfig: { enabled: true, messageTokens: { min: 10_000, max: 50_000 } },
    });

    expect(settings.reflector.baseThreshold).toBe(40_000);
  });

  it('keeps fixed thresholds out of adaptive mode', () => {
    const settings = getObservationalMemorySettings({
      record: undefined,
      agentConfig: { enabled: true, messageTokens: 30_000, observationTokens: 6_000 },
    });

    expect(settings.totalBudget).toBe(0);
    expect(settings.observer.baseThreshold).toBeUndefined();
    expect(settings.reflector.baseThreshold).toBeUndefined();
  });
});
