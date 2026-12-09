import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { estimateModelCost } from '../index';
import { estimateCosts } from './estimator';
import { pickModelsDevCosts } from './models-dev';
import { PricingRegistry } from './pricing-registry';
import { TokenMetrics } from './types';

const fixturePath = path.join(import.meta.dirname, '__fixtures__', 'pricing-data-test.json');
const pricingRegistry = PricingRegistry.fromModelsDev(JSON.parse(fs.readFileSync(fixturePath, 'utf-8')));

describe('estimateCosts', () => {
  it.each([
    ['gpt-5.6', 'openai/gpt-5-6', 0.004, 0.0004, 0.005, 0.02, 0.000008, 0.00003],
    ['gpt-5.6-sol', 'openai/gpt-5-6-sol', 0.004, 0.0004, 0.005, 0.02, 0.000008, 0.00003],
    ['gpt-5.6-terra', 'openai/gpt-5-6-terra', 0.002, 0.0002, 0.0025, 0.012, 0.000004, 0.000018],
    ['gpt-5.6-luna', 'openai/gpt-5-6-luna', 0.0002, 0.00002, 0.00025, 0.0012, 0.0000004, 0.0000018],
    ['gpt-6-luna', 'openai/gpt-6-luna', 0.0001, 0.00001, 0.000125, 0.0005, 0.0000002, 0.00000075],
  ])(
    'estimates OpenAI pricing for %s',
    (
      model,
      pricingId,
      inputCost,
      cacheReadCost,
      cacheWriteCost,
      outputCost,
      longContextInputRate,
      longContextOutputRate,
    ) => {
      const costs = estimateCosts(
        {
          provider: 'openai',
          model,
          usage: {
            inputTokens: 3_000,
            outputTokens: 1_000,
            inputDetails: { text: 1_000, cacheRead: 1_000, cacheWrite: 1_000 },
            outputDetails: { text: 1_000 },
          },
        },
        pricingRegistry,
      );

      expect(costs.get(TokenMetrics.INPUT_TEXT)?.estimatedCost).toBeCloseTo(inputCost);
      expect(costs.get(TokenMetrics.INPUT_CACHE_READ)?.estimatedCost).toBeCloseTo(cacheReadCost);
      expect(costs.get(TokenMetrics.INPUT_CACHE_WRITE)?.estimatedCost).toBeCloseTo(cacheWriteCost);
      expect(costs.get(TokenMetrics.OUTPUT_TEXT)?.estimatedCost).toBeCloseTo(outputCost);
      expect(costs.get(TokenMetrics.TOTAL_INPUT)?.costMetadata).toEqual({ pricing_id: pricingId, tier_index: 0 });

      const longContextCosts = estimateCosts(
        {
          provider: 'openai',
          model,
          usage: { inputTokens: 272_001, outputTokens: 1_000 },
        },
        pricingRegistry,
      );

      expect(longContextCosts.get(TokenMetrics.TOTAL_INPUT)?.estimatedCost).toBeCloseTo(272_001 * longContextInputRate);
      expect(longContextCosts.get(TokenMetrics.TOTAL_OUTPUT)?.estimatedCost).toBeCloseTo(1_000 * longContextOutputRate);
      expect(longContextCosts.get(TokenMetrics.TOTAL_INPUT)?.costMetadata).toEqual({
        pricing_id: pricingId,
        tier_index: 1,
      });
    },
  );

  it.each([
    ['claude-fable-5', 'anthropic/claude-fable-5', 0.01, 0.001, 0.0125, 0.05],
    ['claude-opus-4-8', 'anthropic/claude-opus-4-8', 0.005, 0.0005, 0.00625, 0.025],
    ['claude-sonnet-5', 'anthropic/claude-sonnet-5', 0.002, 0.0002, 0.0025, 0.01],
  ])('estimates Anthropic pricing for %s', (model, pricingId, inputCost, cacheReadCost, cacheWriteCost, outputCost) => {
    const costs = estimateCosts(
      {
        provider: 'anthropic',
        model,
        usage: {
          inputTokens: 3_000,
          outputTokens: 1_000,
          inputDetails: { text: 1_000, cacheRead: 1_000, cacheWrite: 1_000 },
          outputDetails: { text: 1_000 },
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.INPUT_TEXT)?.estimatedCost).toBeCloseTo(inputCost);
    expect(costs.get(TokenMetrics.INPUT_CACHE_READ)?.estimatedCost).toBeCloseTo(cacheReadCost);
    expect(costs.get(TokenMetrics.INPUT_CACHE_WRITE)?.estimatedCost).toBeCloseTo(cacheWriteCost);
    expect(costs.get(TokenMetrics.OUTPUT_TEXT)?.estimatedCost).toBeCloseTo(outputCost);
    expect(costs.get(TokenMetrics.TOTAL_INPUT)?.costMetadata).toEqual({ pricing_id: pricingId, tier_index: 0 });
  });

  it('estimates Anthropic cache writes using TTL-specific rates without double charging', () => {
    const costs = estimateCosts(
      {
        provider: 'anthropic',
        model: 'claude-sonnet-5',
        usage: {
          inputTokens: 2_000,
          outputTokens: 0,
          inputDetails: { text: 1_000, cacheWrite: 1_000, cacheWrite5m: 500, cacheWrite1h: 500 },
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.INPUT_CACHE_WRITE_5M)?.estimatedCost).toBeCloseTo(0.00125);
    expect(costs.get(TokenMetrics.INPUT_CACHE_WRITE_1H)?.estimatedCost).toBeCloseTo(0.002);
    expect(costs.get(TokenMetrics.INPUT_CACHE_WRITE)?.estimatedCost).toBeCloseTo(0.00325);
    expect(costs.get(TokenMetrics.TOTAL_INPUT)?.estimatedCost).toBeCloseTo(0.00525);
  });

  it('prices the unclassified remainder from mixed TTL-aware and aggregate-only cache writes', () => {
    const costs = estimateCosts(
      {
        provider: 'anthropic',
        model: 'claude-sonnet-5',
        usage: {
          inputTokens: 2_500,
          outputTokens: 0,
          inputDetails: { text: 1_000, cacheWrite: 1_500, cacheWrite5m: 500 },
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.INPUT_CACHE_WRITE_5M)?.estimatedCost).toBeCloseTo(0.00125);
    expect(costs.get(TokenMetrics.INPUT_CACHE_WRITE)?.estimatedCost).toBeCloseTo(0.00375);
    expect(costs.get(TokenMetrics.TOTAL_INPUT)?.estimatedCost).toBeCloseTo(0.00575);
  });

  it('prices the aggregate remainder when only the 1-hour TTL bucket is available', () => {
    const costs = estimateCosts(
      {
        provider: 'anthropic',
        model: 'claude-sonnet-5',
        usage: {
          inputTokens: 2_000,
          outputTokens: 0,
          inputDetails: { text: 1_000, cacheWrite: 1_000, cacheWrite1h: 400 },
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.INPUT_CACHE_WRITE_1H)?.estimatedCost).toBeCloseTo(0.0016);
    expect(costs.get(TokenMetrics.INPUT_CACHE_WRITE)?.estimatedCost).toBeCloseTo(0.0031);
    expect(costs.get(TokenMetrics.TOTAL_INPUT)?.estimatedCost).toBeCloseTo(0.0051);
  });

  it('clamps the unclassified cache-write remainder when TTL buckets exceed the aggregate', () => {
    const costs = estimateCosts(
      {
        provider: 'anthropic',
        model: 'claude-sonnet-5',
        usage: {
          inputTokens: 1_500,
          outputTokens: 0,
          inputDetails: { text: 1_000, cacheWrite: 500, cacheWrite5m: 400, cacheWrite1h: 300 },
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.INPUT_CACHE_WRITE_5M)?.estimatedCost).toBeCloseTo(0.001);
    expect(costs.get(TokenMetrics.INPUT_CACHE_WRITE_1H)?.estimatedCost).toBeCloseTo(0.0012);
    expect(costs.get(TokenMetrics.INPUT_CACHE_WRITE)?.estimatedCost).toBeCloseTo(0.0022);
    expect(costs.get(TokenMetrics.TOTAL_INPUT)?.estimatedCost).toBeCloseTo(0.0042);
  });

  it('estimates Google pricing for gemini-3.5-flash', () => {
    const costs = estimateCosts(
      {
        provider: 'google',
        model: 'gemini-3.5-flash',
        usage: {
          inputTokens: 2_000,
          outputTokens: 1_000,
          inputDetails: { text: 1_000, cacheRead: 1_000 },
          outputDetails: { text: 1_000 },
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.INPUT_TEXT)?.estimatedCost).toBeCloseTo(0.0015);
    expect(costs.get(TokenMetrics.INPUT_CACHE_READ)?.estimatedCost).toBeCloseTo(0.00015);
    expect(costs.get(TokenMetrics.OUTPUT_TEXT)?.estimatedCost).toBeCloseTo(0.009);
    expect(costs.get(TokenMetrics.TOTAL_INPUT)?.costMetadata).toEqual({
      pricing_id: 'google/gemini-3-5-flash',
      tier_index: 0,
    });
  });

  it.each([
    ['grok-4.5', 'xai/grok-4-5', 0.002, 0.0003, 0.006, 0.000004, 0.0000006, 0.000012],
    ['grok-build-0.1', 'xai/grok-build-0-1', 0.001, 0.0002, 0.002, 0.000002, 0.0000004, 0.000004],
  ])(
    'estimates xAI pricing for %s',
    (model, pricingId, inputCost, cacheReadCost, outputCost, longInputRate, longCacheReadRate, longOutputRate) => {
      const costs = estimateCosts(
        {
          provider: 'xai',
          model,
          usage: {
            inputTokens: 2_000,
            outputTokens: 1_000,
            inputDetails: { text: 1_000, cacheRead: 1_000 },
            outputDetails: { text: 1_000 },
          },
        },
        pricingRegistry,
      );

      expect(costs.get(TokenMetrics.INPUT_TEXT)?.estimatedCost).toBeCloseTo(inputCost);
      expect(costs.get(TokenMetrics.INPUT_CACHE_READ)?.estimatedCost).toBeCloseTo(cacheReadCost);
      expect(costs.get(TokenMetrics.OUTPUT_TEXT)?.estimatedCost).toBeCloseTo(outputCost);
      expect(costs.get(TokenMetrics.TOTAL_INPUT)?.costMetadata).toEqual({ pricing_id: pricingId, tier_index: 0 });

      const longContextCosts = estimateCosts(
        {
          provider: 'xai',
          model,
          usage: {
            inputTokens: 201_000,
            outputTokens: 1_000,
            inputDetails: { text: 200_000, cacheRead: 1_000 },
            outputDetails: { text: 1_000 },
          },
        },
        pricingRegistry,
      );

      expect(longContextCosts.get(TokenMetrics.INPUT_TEXT)?.estimatedCost).toBeCloseTo(200_000 * longInputRate);
      expect(longContextCosts.get(TokenMetrics.INPUT_CACHE_READ)?.estimatedCost).toBeCloseTo(1_000 * longCacheReadRate);
      expect(longContextCosts.get(TokenMetrics.OUTPUT_TEXT)?.estimatedCost).toBeCloseTo(1_000 * longOutputRate);
      expect(longContextCosts.get(TokenMetrics.TOTAL_INPUT)?.costMetadata).toEqual({
        pricing_id: pricingId,
        tier_index: 1,
      });
    },
  );

  it('returns total-row error contexts when provider and model do not match a pricing row', () => {
    const costs = estimateCosts(
      {
        provider: 'openai',
        model: 'definitely-not-a-real-model',
        usage: {
          inputTokens: 1_000,
          outputTokens: 100,
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toEqual({
      provider: 'openai',
      model: 'definitely-not-a-real-model',
      costMetadata: { error: 'no_matching_model' },
    });
    expect(costs.get(TokenMetrics.TOTAL_OUTPUT)).toEqual({
      provider: 'openai',
      model: 'definitely-not-a-real-model',
      costMetadata: { error: 'no_matching_model' },
    });
  });

  it('applies pricing lookup failures to the same detail rows auto-extract will emit', () => {
    const costs = estimateCosts(
      {
        provider: 'openai',
        model: 'definitely-not-a-real-model',
        usage: {
          inputTokens: 0,
          outputTokens: 5,
          inputDetails: {
            text: 10,
            cacheRead: 5,
          },
          outputDetails: {
            text: 5,
          },
        },
      },
      pricingRegistry,
    );

    const expectedError = {
      provider: 'openai',
      model: 'definitely-not-a-real-model',
      costMetadata: { error: 'no_matching_model' },
    };

    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toEqual(expectedError);
    expect(costs.get(TokenMetrics.TOTAL_OUTPUT)).toEqual(expectedError);
    expect(costs.get(TokenMetrics.INPUT_TEXT)).toEqual(expectedError);
    expect(costs.get(TokenMetrics.INPUT_CACHE_READ)).toEqual(expectedError);
    expect(costs.get(TokenMetrics.OUTPUT_TEXT)).toEqual(expectedError);
  });

  it('uses the base tier for total input when the base tier applies', () => {
    const costs = estimateCosts(
      {
        provider: 'google',
        model: 'gemini-2-5-pro',
        usage: {
          inputTokens: 1_000,
          outputTokens: 100,
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toEqual({
      provider: 'google',
      model: 'gemini-2-5-pro',
      estimatedCost: 0.00125,
      costUnit: 'USD',
      costMetadata: {
        pricing_id: 'google/gemini-2-5-pro',
        tier_index: 0,
      },
    });

    const thresholdCosts = estimateCosts(
      {
        provider: 'google',
        model: 'gemini-2-5-pro',
        usage: {
          inputTokens: 300_000,
          outputTokens: 100,
          inputDetails: {
            text: 1_000,
          },
        },
      },
      pricingRegistry,
    );

    expect(thresholdCosts.get(TokenMetrics.INPUT_TEXT)).toEqual({
      provider: 'google',
      model: 'gemini-2-5-pro',
      estimatedCost: 0.0025,
      costUnit: 'USD',
      costMetadata: {
        pricing_id: 'google/gemini-2-5-pro',
        tier_index: 1,
      },
    });
  });

  it('keeps total-row fallback when a mode has no successful detail cost rows', () => {
    const costs = estimateCosts(
      {
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: {
          inputTokens: 500,
          outputTokens: 200,
          inputDetails: {
            audio: 15,
            image: 5,
          },
          outputDetails: {
            audio: 10,
            image: 10,
          },
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)?.estimatedCost).toBeCloseTo(0.000075);
    expect(costs.get(TokenMetrics.TOTAL_OUTPUT)?.estimatedCost).toBeCloseTo(0.00012);
    expect(costs.get(TokenMetrics.INPUT_AUDIO)?.costMetadata).toEqual({
      pricing_id: 'openai/gpt-4o-mini',
      tier_index: 0,
      error: 'no_pricing_for_usage_type',
    });
    expect(costs.get(TokenMetrics.OUTPUT_AUDIO)?.costMetadata).toEqual({
      pricing_id: 'openai/gpt-4o-mini',
      tier_index: 0,
      error: 'no_pricing_for_usage_type',
    });
  });

  it('prices reasoning tokens at the reasoning rate, or the output rate when the model has none', () => {
    const registry = PricingRegistry.fromModelsDev({
      openai: {
        models: {
          'with-rate': { cost: { input: 1, output: 4, reasoning: 2 } },
          'without-rate': { cost: { input: 1, output: 4 } },
        },
      },
    });
    const usage = { inputTokens: 0, outputTokens: 1_000, outputDetails: { text: 400, reasoning: 600 } };

    const withRate = estimateCosts({ provider: 'openai', model: 'with-rate', usage }, registry);
    expect(withRate.get(TokenMetrics.OUTPUT_REASONING)?.estimatedCost).toBeCloseTo(600 * 2e-6, 10);
    expect(withRate.get(TokenMetrics.TOTAL_OUTPUT)?.estimatedCost).toBeCloseTo(400 * 4e-6 + 600 * 2e-6, 10);

    const withoutRate = estimateCosts({ provider: 'openai', model: 'without-rate', usage }, registry);
    expect(withoutRate.get(TokenMetrics.OUTPUT_REASONING)?.estimatedCost).toBeCloseTo(600 * 4e-6, 10);
    expect(withoutRate.get(TokenMetrics.TOTAL_OUTPUT)?.estimatedCost).toBeCloseTo(1_000 * 4e-6, 10);
    expect(withoutRate.get(TokenMetrics.TOTAL_OUTPUT)?.costMetadata).toEqual({
      pricing_id: 'openai/without-rate',
      tier_index: 0,
    });
  });

  it('prices fast mode calls at the fast mode price that models.dev lists', () => {
    const registry = PricingRegistry.fromModelsDev(
      pickModelsDevCosts({
        anthropic: {
          models: {
            'claude-opus-5-5': {
              cost: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
              experimental: {
                modes: {
                  fast: {
                    cost: { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
                    provider: { body: { speed: 'fast' } },
                  },
                },
              },
            },
            'no-fast-price': { cost: { input: 4, output: 20 } },
          },
        },
      }),
    );
    const usage = {
      inputTokens: 1_100,
      outputTokens: 100,
      inputDetails: { text: 100, cacheRead: 1_000 },
      outputDetails: { text: 100 },
    };

    const fast = estimateCosts(
      { provider: 'anthropic', model: 'claude-opus-5-5', usage, serviceTier: 'fast' },
      registry,
    );
    expect(fast.get(TokenMetrics.TOTAL_INPUT)?.estimatedCost).toBeCloseTo(100 * 8e-6 + 1_000 * 0.4e-6, 12);
    expect(fast.get(TokenMetrics.TOTAL_OUTPUT)?.estimatedCost).toBeCloseTo(100 * 40e-6, 12);
    expect(fast.get(TokenMetrics.TOTAL_OUTPUT)?.costMetadata).toEqual({
      pricing_id: 'anthropic/claude-opus-5-5',
      serviceTier: 'fast',
      tier_index: 0,
    });

    // Without a fast price, the standard price applies, as before.
    const noFastPrice = estimateCosts(
      {
        provider: 'anthropic',
        model: 'no-fast-price',
        usage: { inputTokens: 100, outputTokens: 100 },
        serviceTier: 'fast',
      },
      registry,
    );
    expect(noFastPrice.get(TokenMetrics.TOTAL_OUTPUT)?.estimatedCost).toBeCloseTo(100 * 20e-6, 12);
  });

  it('sums successfully priced detail rows onto totals and marks partial coverage', () => {
    const costs = estimateCosts(
      {
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: {
          inputTokens: 500,
          outputTokens: 200,
          inputDetails: {
            text: 400,
            cacheRead: 50,
            cacheWrite: 30,
            audio: 15,
            image: 5,
          },
          outputDetails: {
            text: 150,
            reasoning: 30,
            audio: 10,
            image: 10,
          },
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)?.estimatedCost).toBeCloseTo(0.00006375);
    expect(costs.get(TokenMetrics.TOTAL_INPUT)?.costMetadata).toEqual({
      pricing_id: 'openai/gpt-4o-mini',
      tier_index: 0,
      error: 'partial_cost',
    });
    expect(costs.get(TokenMetrics.TOTAL_OUTPUT)?.estimatedCost).toBeCloseTo(0.000108, 10);
    expect(costs.get(TokenMetrics.TOTAL_OUTPUT)?.costMetadata).toEqual({
      pricing_id: 'openai/gpt-4o-mini',
      tier_index: 0,
      error: 'partial_cost',
    });
    expect(costs.get(TokenMetrics.INPUT_TEXT)?.estimatedCost).toBeCloseTo(0.00006);
    expect(costs.get(TokenMetrics.INPUT_CACHE_READ)?.estimatedCost).toBeCloseTo(0.00000375);
    expect(costs.get(TokenMetrics.OUTPUT_TEXT)?.estimatedCost).toBeCloseTo(0.00009);
    expect(costs.get(TokenMetrics.OUTPUT_REASONING)?.estimatedCost).toBeCloseTo(0.000018, 10);
  });

  it('adds summed detail costs onto totals when a mode has successful detail costs', () => {
    const costs = estimateCosts(
      {
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        usage: {
          inputTokens: 160,
          outputTokens: 40,
          inputDetails: {
            text: 120,
            cacheRead: 40,
          },
          outputDetails: {
            text: 40,
          },
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)?.estimatedCost).toBeCloseTo(0.000372);
    expect(costs.get(TokenMetrics.TOTAL_OUTPUT)?.estimatedCost).toBeCloseTo(0.0006);
    expect(costs.get(TokenMetrics.INPUT_TEXT)?.estimatedCost).toBeCloseTo(0.00036);
    expect(costs.get(TokenMetrics.INPUT_CACHE_READ)?.estimatedCost).toBeCloseTo(0.000012);
    expect(costs.get(TokenMetrics.OUTPUT_TEXT)?.estimatedCost).toBeCloseTo(0.0006);
  });

  it('keeps zero-valued totals when aggregate counts are explicitly provided', () => {
    const costs = estimateCosts(
      {
        provider: 'openai',
        model: 'gpt-4o-mini',
        usage: {
          inputTokens: 0,
          outputTokens: 0,
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toEqual({
      provider: 'openai',
      model: 'gpt-4o-mini',
      estimatedCost: 0,
      costUnit: 'USD',
      costMetadata: {
        pricing_id: 'openai/gpt-4o-mini',
        tier_index: 0,
      },
    });
    expect(costs.get(TokenMetrics.TOTAL_OUTPUT)).toEqual({
      provider: 'openai',
      model: 'gpt-4o-mini',
      estimatedCost: 0,
      costUnit: 'USD',
      costMetadata: {
        pricing_id: 'openai/gpt-4o-mini',
        tier_index: 0,
      },
    });
  });

  it('falls back to base model pricing when model name has date suffix', () => {
    // Model names like "gpt-4o-mini-2024-07-18" should match "gpt-4o-mini" pricing
    const costs = estimateCosts(
      {
        provider: 'openai',
        model: 'gpt-4o-mini-2024-07-18',
        usage: {
          inputTokens: 1_000,
          outputTokens: 100,
        },
      },
      pricingRegistry,
    );

    // The cost context reflects the matched pricing model's name (base model)
    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toEqual({
      provider: 'openai',
      model: 'gpt-4o-mini',
      estimatedCost: 0.00015,
      costUnit: 'USD',
      costMetadata: {
        pricing_id: 'openai/gpt-4o-mini',
        tier_index: 0,
      },
    });
  });

  it('falls back to base model pricing when model name has dots and date suffix', () => {
    // Model names like "gpt-5.4-mini-2026-03-17" should match "gpt-5-4-mini" pricing
    // (dots converted to dashes, then date suffix stripped)
    const costs = estimateCosts(
      {
        provider: 'openai',
        model: 'gpt-4o.mini-2024-07-18',
        usage: {
          inputTokens: 1_000,
          outputTokens: 100,
        },
      },
      pricingRegistry,
    );

    // gpt-4o.mini-2024-07-18 -> gpt-4o-mini (dots to dashes, strip date)
    // Cost context reflects the matched pricing model
    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toEqual({
      provider: 'openai',
      model: 'gpt-4o-mini',
      estimatedCost: 0.00015,
      costUnit: 'USD',
      costMetadata: {
        pricing_id: 'openai/gpt-4o-mini',
        tier_index: 0,
      },
    });
  });

  it('strips Anthropic-style date suffix (YYYYMMDD format)', () => {
    // Anthropic uses YYYYMMDD format: claude-sonnet-4-5-20250929
    const costs = estimateCosts(
      {
        provider: 'anthropic',
        model: 'claude-sonnet-4-5-20250929',
        usage: {
          inputTokens: 1_000,
          outputTokens: 100,
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      estimatedCost: 0.003,
      costUnit: 'USD',
      costMetadata: {
        pricing_id: 'anthropic/claude-sonnet-4-5',
        tier_index: 0,
      },
    });
  });

  it('strips Anthropic-style date suffix with trailing suffix (e.g., -thinking)', () => {
    // Anthropic sometimes has suffixes after the date: claude-sonnet-4-5-20250929-thinking
    const costs = estimateCosts(
      {
        provider: 'anthropic',
        model: 'claude-sonnet-4-5-20250929-thinking',
        usage: {
          inputTokens: 1_000,
          outputTokens: 100,
        },
      },
      pricingRegistry,
    );

    // Should strip date but keep -thinking suffix for lookup
    // Falls back to claude-sonnet-4-5 since claude-sonnet-4-5-thinking isn't in fixture
    // But the stripping produces claude-sonnet-4-5-thinking, which won't match
    // So it should fail to find the model
    expect(costs.get(TokenMetrics.TOTAL_INPUT)?.costMetadata).toEqual({
      error: 'no_matching_model',
    });
  });

  it('resolves OpenRouter "vendor/model" ids when pricing data keeps the vendor prefix', () => {
    // OpenRouter reports model ids with a slash separator, but pricing entries
    // flatten them with a dash (e.g. "xiaomi/mimo-v2-pro" → "xiaomi-mimo-v2-pro").
    const costs = estimateCosts(
      {
        provider: 'openrouter',
        model: 'xiaomi/mimo-v2-pro-20260318',
        usage: {
          inputTokens: 1_000,
          outputTokens: 100,
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toEqual({
      provider: 'openrouter',
      model: 'xiaomi-mimo-v2-pro',
      estimatedCost: 0.001,
      costUnit: 'USD',
      costMetadata: {
        pricing_id: 'openrouter/xiaomi-mimo-v2-pro',
        tier_index: 0,
      },
    });
  });

  it('resolves OpenRouter "vendor/model" ids when pricing data drops the vendor prefix', () => {
    // Some OpenRouter pricing rows omit the vendor prefix entirely
    // (e.g. "openai/gpt-5-mini" is stored as "gpt-5-mini").
    const costs = estimateCosts(
      {
        provider: 'openrouter',
        model: 'openai/gpt-5-mini-2025-08-07',
        usage: {
          inputTokens: 1_000,
          outputTokens: 100,
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toEqual({
      provider: 'openrouter',
      model: 'gpt-5-mini',
      estimatedCost: 0.00025,
      costUnit: 'USD',
      costMetadata: {
        pricing_id: 'openrouter/gpt-5-mini',
        tier_index: 0,
      },
    });
  });

  it('resolves OpenRouter "vendor/model" ids whose version contains a dot', () => {
    // OpenRouter keeps the dotted version in the route id (e.g.
    // "google/gemini-2.5-flash"), but pricing keys flatten dots to dashes
    // ("gemini-2-5-flash"). The vendor-stripped id must be dot-flattened too.
    const costs = estimateCosts(
      {
        provider: 'openrouter',
        model: 'google/gemini-2.5-flash',
        usage: {
          inputTokens: 1_000,
          outputTokens: 100,
        },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toEqual({
      provider: 'openrouter',
      model: 'gemini-2-5-flash',
      estimatedCost: 0.001,
      costUnit: 'USD',
      costMetadata: {
        pricing_id: 'openrouter/gemini-2-5-flash',
        tier_index: 0,
      },
    });
  });

  it.each([
    ['anthropic/claude-haiku-4.5', 'vercel/claude-haiku-4-5', 0.001],
    ['amazon/nova-micro', 'vercel/amazon-nova-micro', 0.000035],
  ])('resolves Vercel AI Gateway model id %s against Vercel pricing', (model, pricingId, estimatedCost) => {
    const costs = estimateCosts(
      {
        provider: 'gateway',
        model,
        usage: { inputTokens: 1_000 },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toMatchObject({
      provider: 'vercel',
      costMetadata: { pricing_id: pricingId },
    });
    expect(costs.get(TokenMetrics.TOTAL_INPUT)?.estimatedCost).toBeCloseTo(estimatedCost);
  });

  it.each(['claude-haiku-4.5', ' /claude-haiku-4.5', 'anthropic/claude/haiku-4.5'])(
    'does not treat invalid Gateway model id %s as Vercel pricing',
    model => {
      const costs = estimateCosts(
        {
          provider: 'gateway',
          model,
          usage: { inputTokens: 1_000 },
        },
        pricingRegistry,
      );

      expect(costs.get(TokenMetrics.TOTAL_INPUT)).toEqual({
        provider: 'gateway',
        model,
        costMetadata: { error: 'no_matching_model' },
      });
    },
  );

  it('prefers exact Gateway pricing before the Vercel fallback', () => {
    const registry = PricingRegistry.fromModelsDev({
      gateway: { models: { 'openai/gpt-4o-mini': { cost: { input: 0.2, output: 0.8 } } } },
      vercel: { models: { 'gpt-4o-mini': { cost: { input: 0.15, output: 0.6 } } } },
    });
    const costs = estimateCosts(
      {
        provider: 'gateway',
        model: 'openai/gpt-4o-mini',
        usage: { inputTokens: 1_000 },
      },
      registry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toMatchObject({
      provider: 'gateway',
      model: 'openai-gpt-4o-mini',
      costMetadata: { pricing_id: 'gateway/openai/gpt-4o-mini' },
    });
    expect(costs.get(TokenMetrics.TOTAL_INPUT)?.estimatedCost).toBeCloseTo(0.0002);
  });

  it.each([
    ['openai.chat', 'gpt-4o-mini', 'openai', 'openai/gpt-4o-mini'],
    ['google.generative-ai', 'gemini-2.0-flash', 'google', 'google/gemini-2-0-flash'],
  ])('falls back from AI SDK provider %s to %s pricing', (provider, model, pricingProvider, pricingId) => {
    const costs = estimateCosts(
      {
        provider,
        model,
        usage: { inputTokens: 1_000 },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toMatchObject({
      provider: pricingProvider,
      costMetadata: { pricing_id: pricingId },
    });
  });

  it.each([
    ['google.vertex.chat', 'gemini-2.0-flash', 'google-vertex', 'google-vertex/gemini-2-0-flash', 0.00015],
    [
      'vertex.maas.chat',
      'deepseek-ai/deepseek-v3.1-maas',
      'google-vertex',
      'google-vertex/deepseek-ai-deepseek-v3-1-maas',
      0.0006,
    ],
    [
      'vertex.anthropic.messages',
      'claude-sonnet-4-5@20250929',
      'google-vertex-anthropic',
      'google-vertex-anthropic/claude-sonnet-4-5',
      0.003,
    ],
  ])('resolves AI SDK provider %s against %s pricing', (provider, model, pricingProvider, pricingId, estimatedCost) => {
    const costs = estimateCosts(
      {
        provider,
        model,
        usage: { inputTokens: 1_000 },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toMatchObject({
      provider: pricingProvider,
      costMetadata: { pricing_id: pricingId },
    });
    expect(costs.get(TokenMetrics.TOTAL_INPUT)?.estimatedCost).toBeCloseTo(estimatedCost);
  });

  it('does not fall back from Google Vertex to direct Google pricing', () => {
    const costs = estimateCosts(
      {
        provider: 'google.vertex.chat',
        model: 'gemini-2.5-pro',
        usage: { inputTokens: 1_000 },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toEqual({
      provider: 'google.vertex.chat',
      model: 'gemini-2.5-pro',
      costMetadata: { error: 'no_matching_model' },
    });
  });

  it('resolves Bedrock inference-profile ids and prices all Anthropic token meters', () => {
    const costs = estimateCosts(
      {
        provider: 'amazon-bedrock',
        model: 'us.anthropic.claude-sonnet-4-6',
        usage: {
          inputTokens: 1_150,
          outputTokens: 100,
          inputDetails: { text: 1_000, cacheRead: 100, cacheWrite: 50 },
          outputDetails: { text: 100 },
        },
      },
      pricingRegistry,
    );

    const expectedCosts = new Map([
      [TokenMetrics.INPUT_TEXT, 0.0033],
      [TokenMetrics.INPUT_CACHE_READ, 0.000033],
      [TokenMetrics.INPUT_CACHE_WRITE, 0.00020625],
      [TokenMetrics.OUTPUT_TEXT, 0.00165],
    ]);
    for (const [metric, estimatedCost] of expectedCosts) {
      expect(costs.get(metric)).toMatchObject({
        provider: 'amazon-bedrock',
        model: 'claude-sonnet-4-6',
        costMetadata: { pricing_id: 'amazon-bedrock/claude-sonnet-4-6' },
      });
      expect(costs.get(metric)?.estimatedCost).toBeCloseTo(estimatedCost);
    }
  });

  it.each([
    ['anthropic.claude-sonnet-4-6-v1', 'amazon-bedrock/claude-sonnet-4-6', 0.0033],
    ['global.anthropic.claude-sonnet-4-5-20250929-v1:0', 'amazon-bedrock/claude-sonnet-4-5', 0.003],
    ['jp.anthropic.claude-sonnet-4-5-20250929-v1:0', 'amazon-bedrock/claude-sonnet-4-5', 0.003],
    ['au.anthropic.claude-sonnet-4-5-20250929-v1:0', 'amazon-bedrock/claude-sonnet-4-5', 0.003],
    ['in.anthropic.claude-sonnet-4-5-20250929-v1:0', 'amazon-bedrock/claude-sonnet-4-5', 0.003],
    ['us.amazon.nova-pro-v1:0', 'amazon-bedrock/amazon-nova-pro', 0.0008],
  ])('resolves Bedrock model id %s', (model, pricingId, estimatedCost) => {
    const costs = estimateCosts(
      {
        provider: 'amazon-bedrock',
        model,
        usage: { inputTokens: 1_000 },
      },
      pricingRegistry,
    );

    expect(costs.get(TokenMetrics.TOTAL_INPUT)).toMatchObject({
      provider: 'amazon-bedrock',
      costMetadata: { pricing_id: pricingId },
    });
    expect(costs.get(TokenMetrics.TOTAL_INPUT)?.estimatedCost).toBeCloseTo(estimatedCost);
  });
});

describe('estimateModelCost', () => {
  it('prices usage the same as the total token metrics', () => {
    const args = {
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      usage: {
        inputTokens: 3_000,
        outputTokens: 1_000,
        inputDetails: { text: 1_000, cacheRead: 1_000, cacheWrite: 1_000 },
        outputDetails: { text: 500, reasoning: 500 },
      },
    };
    const costs = estimateCosts(args);
    const inputCost = costs.get(TokenMetrics.TOTAL_INPUT)!.estimatedCost!;
    const outputCost = costs.get(TokenMetrics.TOTAL_OUTPUT)!.estimatedCost!;

    expect(inputCost).toBeGreaterThan(0);
    expect(estimateModelCost(args)).toEqual({
      inputCost,
      outputCost,
      totalCost: inputCost + outputCost,
      costUnit: 'USD',
      partial: false,
    });
  });

  it('prices the usage of a model result the same as span usage', () => {
    const provider = 'anthropic';
    const model = 'claude-opus-5-5';
    // `result.usage` of a call that wrote 10,500 tokens to the 1-hour cache.
    const resultUsage = {
      inputTokens: 10_509,
      outputTokens: 5,
      cachedInputTokens: 0,
      cacheCreationInputTokens: 10_500,
      cacheCreationInputTokens5m: 0,
      cacheCreationInputTokens1h: 10_500,
    };
    const spanUsage = {
      inputTokens: 10_509,
      outputTokens: 5,
      inputDetails: { text: 9, cacheRead: 0, cacheWrite: 10_500, cacheWrite5m: 0, cacheWrite1h: 10_500 },
      outputDetails: { text: 5 },
    };

    expect(estimateModelCost({ provider, model, usage: resultUsage })).toEqual(
      estimateModelCost({ provider, model, usage: spanUsage }),
    );
  });

  it('prices cache tokens that only the provider metadata reports', () => {
    const provider = 'anthropic';
    const model = 'claude-opus-5-5';
    // An AI SDK v5 Anthropic result. Its `inputTokens` leaves out the 10,500 tokens written to the cache.
    const usage = {
      inputTokens: 9,
      outputTokens: 5,
      cachedInputTokens: 0,
      cacheCreationInputTokens5m: 10_500,
      cacheCreationInputTokens1h: 0,
    };
    const providerMetadata = { anthropic: { cacheCreationInputTokens: 10_500 } };
    const spanUsage = {
      inputTokens: 10_509,
      outputTokens: 5,
      inputDetails: { text: 9, cacheWrite: 10_500, cacheWrite5m: 10_500 },
      outputDetails: { text: 5 },
    };

    expect(estimateModelCost({ provider, model, usage, providerMetadata })).toEqual(
      estimateModelCost({ provider, model, usage: spanUsage }),
    );
  });

  it('prices a result that Anthropic ran in fast mode at the fast price', () => {
    const args = { provider: 'anthropic', model: 'claude-opus-5-5', usage: { inputTokens: 1_000, outputTokens: 100 } };
    const standard = estimateModelCost(args)!;
    const fast = estimateModelCost({ ...args, providerMetadata: { anthropic: { usage: { speed: 'fast' } } } })!;

    // The bundled models.dev prices list Claude Opus 5.5 fast mode at two times the standard price.
    expect(fast.totalCost).toBeCloseTo(standard.totalCost * 2, 12);
  });

  it('prices a result that OpenAI ran in the flex or fast tier at that tier price', () => {
    const args = { provider: 'openai', model: 'gpt-5-mini', usage: { inputTokens: 1_000, outputTokens: 100 } };
    const standard = estimateModelCost(args)!;
    const inTier = (serviceTier: string) =>
      estimateModelCost({ ...args, providerMetadata: { openai: { serviceTier } } })!.totalCost;

    // The bundled models.dev prices list GPT-5 mini flex at half the standard price, and fast at 1.8 times.
    expect(inTier('flex')).toBeCloseTo(standard.totalCost / 2, 12);
    expect(inTier('fast')).toBeCloseTo(standard.totalCost * 1.8, 12);
    // OpenAI renamed priority to fast. GPT-5 models still report `priority`.
    expect(inTier('priority')).toBeCloseTo(standard.totalCost * 1.8, 12);
    expect(inTier('default')).toBeCloseTo(standard.totalCost, 12);
  });

  it('prices the text tokens that the usage details leave out', () => {
    const provider = 'anthropic';
    const model = 'claude-opus-5-5';

    expect(
      estimateModelCost({
        provider,
        model,
        usage: {
          inputTokens: 1_000,
          outputTokens: 1_000,
          inputDetails: { cacheRead: 800 },
          outputDetails: { reasoning: 600 },
        },
      }),
    ).toEqual(
      estimateModelCost({
        provider,
        model,
        usage: {
          inputTokens: 1_000,
          outputTokens: 1_000,
          inputDetails: { text: 200, cacheRead: 800 },
          outputDetails: { text: 400, reasoning: 600 },
        },
      }),
    );
    // A cache-write total lower than its 5m and 1h parts: the parts are priced, so they are not text.
    expect(
      estimateModelCost({
        provider,
        model,
        usage: { inputTokens: 100, inputDetails: { cacheWrite: 0, cacheWrite5m: 100 } },
      }),
    ).toEqual(
      estimateModelCost({
        provider,
        model,
        usage: { inputTokens: 100, inputDetails: { text: 0, cacheWrite: 0, cacheWrite5m: 100 } },
      }),
    );
  });

  it('marks the estimate as partial when some tokens have no price', () => {
    const spy = vi
      .spyOn(PricingRegistry, 'getGlobal')
      .mockReturnValue(
        PricingRegistry.fromModelsDev({ acme: { models: { 'no-cache-price': { cost: { input: 1, output: 2 } } } } }),
      );
    onTestFinished(() => spy.mockRestore());

    expect(
      estimateModelCost({
        provider: 'acme',
        model: 'no-cache-price',
        usage: { inputTokens: 1_000_000, outputTokens: 0, inputDetails: { text: 100_000, cacheRead: 900_000 } },
      }),
    ).toEqual({
      inputCost: expect.closeTo(0.1),
      outputCost: 0,
      totalCost: expect.closeTo(0.1),
      costUnit: 'USD',
      partial: true,
    });
    // When no input detail has a price, every input token gets the input price.
    expect(
      estimateModelCost({
        provider: 'acme',
        model: 'no-cache-price',
        usage: { inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 1_000_000 },
      }),
    ).toMatchObject({ inputCost: expect.closeTo(1), partial: true });
  });

  it('returns undefined for a model with no price', () => {
    expect(
      estimateModelCost({ provider: 'acme', model: 'no-such-model', usage: { inputTokens: 10, outputTokens: 10 } }),
    ).toBeUndefined();
  });
});
