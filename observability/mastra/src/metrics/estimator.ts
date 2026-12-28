import type { CostContext, UsageStats } from '@mastra/core/observability';
import type { LanguageModelUsage, ProviderMetadata } from '@mastra/core/stream';
import { extractUsageMetrics, getServiceTier } from '../usage';
import type { PricingTier, PricingModel } from './pricing-model';
import { PricingRegistry } from './pricing-registry';
import { TokenMetrics, PricingMeter } from './types';
import { getTokenMetricSamples } from './usage-metrics';

/** The estimated cost of one model call. */
export interface ModelCostEstimate {
  /** Cost of the input tokens, including cache reads and writes. */
  inputCost: number;
  /** Cost of the output tokens, including reasoning tokens. */
  outputCost: number;
  totalCost: number;
  /** Currency of the costs, such as `USD`. */
  costUnit: string;
  /** `true` when Mastra has no price for some of the tokens, such as cache reads. The costs aren't exact then. */
  partial: boolean;
}

/**
 * Estimates the cost of a model call from its token usage, with the same prices and rules Mastra
 * uses for the cost of its token metrics. Returns `undefined` when Mastra has no price for the model.
 */
export function estimateModelCost(args: {
  provider: string;
  model: string;
  /** The usage of a model result, such as `result.usage`, or the `UsageStats` of a span. */
  usage: Partial<LanguageModelUsage> | UsageStats;
  /**
   * The provider metadata of a model result, such as `result.providerMetadata`. Some providers report
   * cache tokens only there, and Anthropic and OpenAI report the service tier there.
   */
  providerMetadata?: ProviderMetadata;
}): ModelCostEstimate | undefined {
  const { provider, model, usage, providerMetadata } = args;
  const costs = estimateCosts({
    provider,
    model,
    usage: toUsageStats(usage, providerMetadata),
    serviceTier: getServiceTier(providerMetadata),
  });
  const totals = [costs.get(TokenMetrics.TOTAL_INPUT), costs.get(TokenMetrics.TOTAL_OUTPUT)];
  const costUnit = totals.find(total => total?.costUnit)?.costUnit;
  if (!costUnit) {
    return undefined;
  }

  const [inputCost, outputCost] = totals.map(total => total?.estimatedCost ?? 0) as [number, number];
  // A total can fall back to the input price when no detail has a price, so check every row.
  const partial = [...costs.values()].some(cost => cost.costMetadata?.error !== undefined);
  return { inputCost, outputCost, totalCost: inputCost + outputCost, costUnit, partial };
}

function toUsageStats(
  usage: Partial<LanguageModelUsage> | UsageStats,
  providerMetadata?: ProviderMetadata,
): UsageStats {
  if (!('inputDetails' in usage) && !('outputDetails' in usage)) {
    return extractUsageMetrics(usage as LanguageModelUsage, providerMetadata);
  }

  // Usage on spans always counts text tokens. Without that count, only the listed details would be priced.
  const { inputTokens, outputTokens, inputDetails, outputDetails } = usage;
  const result = { ...usage };
  if (inputDetails && inputDetails.text === undefined && inputTokens !== undefined) {
    // estimateCosts charges the larger of the two cache-write counts.
    const cacheWrite = Math.max(
      inputDetails.cacheWrite ?? 0,
      (inputDetails.cacheWrite5m ?? 0) + (inputDetails.cacheWrite1h ?? 0),
    );
    const otherTokens =
      (inputDetails.cacheRead ?? 0) + cacheWrite + (inputDetails.audio ?? 0) + (inputDetails.image ?? 0);
    result.inputDetails = { ...inputDetails, text: Math.max(0, inputTokens - otherTokens) };
  }
  if (outputDetails && outputDetails.text === undefined && outputTokens !== undefined) {
    const otherTokens = (outputDetails.reasoning ?? 0) + (outputDetails.audio ?? 0) + (outputDetails.image ?? 0);
    result.outputDetails = { ...outputDetails, text: Math.max(0, outputTokens - otherTokens) };
  }
  return result;
}

export function estimateCosts(
  args: {
    provider: string;
    model: string;
    usage: UsageStats;
    /**
     * The service tier the calls ran in, named like the models.dev modes, such as `fast` or `flex`.
     * Without a price for the tier, the standard price applies.
     */
    serviceTier?: string;
  },
  pricingRegistry: PricingRegistry | null = PricingRegistry.getGlobal(),
): Map<TokenMetrics, CostContext> {
  const { provider, model, usage, serviceTier } = args;
  const results = new Map<TokenMetrics, CostContext>();

  const standardPricingModel = pricingRegistry?.get({ provider, model });
  if (!standardPricingModel) {
    const errorContext: CostContext = { costMetadata: { error: 'no_matching_model' }, provider, model };
    applyErrorContextForUsage(results, usage, errorContext);
    return results;
  }
  const tierPricingModel = serviceTier ? standardPricingModel.inMode(serviceTier) : undefined;
  const pricingModel = tierPricingModel ?? standardPricingModel;
  const costMetadata: Record<string, unknown> = {
    pricing_id: pricingModel.id,
    ...(tierPricingModel && { serviceTier }),
  };

  const pricingTier = pricingModel.getPricingTierForUsage(usage);
  if (!pricingTier) {
    const errorContext: CostContext = { costMetadata: { ...costMetadata, error: 'no_matching_tier' }, provider, model };
    applyErrorContextForUsage(results, usage, errorContext);
    return results;
  }
  costMetadata['tier_index'] = pricingTier.index;

  const estimateFields = {
    pricingModel,
    pricingTier,
    costMetadata,
  };

  const inputDetailResults: Array<{ success: boolean; costContext: CostContext }> = [];
  if (usage.inputDetails?.audio) {
    const result = estimateCostForMeter({
      meter: PricingMeter.INPUT_AUDIO_TOKENS,
      tokenCount: usage.inputDetails.audio,
      ...estimateFields,
    });
    results.set(TokenMetrics.INPUT_AUDIO, result.costContext);
    inputDetailResults.push(result);
  }

  if (usage.inputDetails?.cacheRead) {
    const result = estimateCostForMeter({
      meter: PricingMeter.INPUT_CACHE_READ_TOKENS,
      tokenCount: usage.inputDetails.cacheRead,
      ...estimateFields,
    });
    results.set(TokenMetrics.INPUT_CACHE_READ, result.costContext);
    inputDetailResults.push(result);
  }

  const cacheWriteDetailResults: Array<{ success: boolean; costContext: CostContext }> = [];
  const cacheWrite5m = usage.inputDetails?.cacheWrite5m ?? 0;
  const cacheWrite1h = usage.inputDetails?.cacheWrite1h ?? 0;
  if (cacheWrite5m > 0) {
    const result = estimateCostForMeter({
      meter: PricingMeter.INPUT_CACHE_WRITE_5M_TOKENS,
      tokenCount: cacheWrite5m,
      ...estimateFields,
    });
    results.set(TokenMetrics.INPUT_CACHE_WRITE_5M, result.costContext);
    cacheWriteDetailResults.push(result);
    inputDetailResults.push(result);
  }
  if (cacheWrite1h > 0) {
    const result = estimateCostForMeter({
      meter: PricingMeter.INPUT_CACHE_WRITE_1H_TOKENS,
      tokenCount: cacheWrite1h,
      ...estimateFields,
    });
    results.set(TokenMetrics.INPUT_CACHE_WRITE_1H, result.costContext);
    cacheWriteDetailResults.push(result);
    inputDetailResults.push(result);
  }
  const unclassifiedCacheWrite = Math.max(0, (usage.inputDetails?.cacheWrite ?? 0) - cacheWrite5m - cacheWrite1h);
  if (unclassifiedCacheWrite > 0) {
    const result = estimateCostForMeter({
      meter: PricingMeter.INPUT_CACHE_WRITE_TOKENS,
      tokenCount: unclassifiedCacheWrite,
      ...estimateFields,
    });
    cacheWriteDetailResults.push(result);
    inputDetailResults.push(result);
  }
  if (cacheWriteDetailResults.length > 0) {
    setCombinedCostContext(
      results,
      TokenMetrics.INPUT_CACHE_WRITE,
      cacheWriteDetailResults,
      pricingModel,
      costMetadata,
    );
  }

  if (usage.inputDetails?.image) {
    const result = estimateCostForMeter({
      meter: PricingMeter.INPUT_IMAGE_TOKENS,
      tokenCount: usage.inputDetails.image,
      ...estimateFields,
    });
    results.set(TokenMetrics.INPUT_IMAGE, result.costContext);
    inputDetailResults.push(result);
  }

  if (usage.inputDetails?.text) {
    const result = estimateCostForMeter({
      meter: PricingMeter.INPUT_TOKENS,
      tokenCount: usage.inputDetails.text,
      ...estimateFields,
    });
    results.set(TokenMetrics.INPUT_TEXT, result.costContext);
    inputDetailResults.push(result);
  }

  setAggregateCostContext({
    results,
    totalMetric: TokenMetrics.TOTAL_INPUT,
    fallbackMeter: PricingMeter.INPUT_TOKENS,
    totalTokenCount: usage.inputTokens,
    detailResults: inputDetailResults,
    ...estimateFields,
  });

  const outputDetailResults: Array<{ success: boolean; costContext: CostContext }> = [];
  if (usage.outputDetails?.audio) {
    const result = estimateCostForMeter({
      meter: PricingMeter.OUTPUT_AUDIO_TOKENS,
      tokenCount: usage.outputDetails.audio,
      ...estimateFields,
    });
    results.set(TokenMetrics.OUTPUT_AUDIO, result.costContext);
    outputDetailResults.push(result);
  }

  if (usage.outputDetails?.image) {
    const result = estimateCostForMeter({
      meter: PricingMeter.OUTPUT_IMAGE_TOKENS,
      tokenCount: usage.outputDetails.image,
      ...estimateFields,
    });
    results.set(TokenMetrics.OUTPUT_IMAGE, result.costContext);
    outputDetailResults.push(result);
  }

  if (usage.outputDetails?.reasoning) {
    const result = estimateCostForMeter({
      // Providers bill reasoning tokens as output tokens unless they publish a separate reasoning rate.
      meter: pricingTier.hasMatchingMeterForUsage(PricingMeter.OUTPUT_REASONING_TOKENS)
        ? PricingMeter.OUTPUT_REASONING_TOKENS
        : PricingMeter.OUTPUT_TOKENS,
      tokenCount: usage.outputDetails.reasoning,
      ...estimateFields,
    });
    results.set(TokenMetrics.OUTPUT_REASONING, result.costContext);
    outputDetailResults.push(result);
  }

  if (usage.outputDetails?.text) {
    const result = estimateCostForMeter({
      meter: PricingMeter.OUTPUT_TOKENS,
      tokenCount: usage.outputDetails.text,
      ...estimateFields,
    });
    results.set(TokenMetrics.OUTPUT_TEXT, result.costContext);
    outputDetailResults.push(result);
  }

  setAggregateCostContext({
    results,
    totalMetric: TokenMetrics.TOTAL_OUTPUT,
    fallbackMeter: PricingMeter.OUTPUT_TOKENS,
    totalTokenCount: usage.outputTokens,
    detailResults: outputDetailResults,
    ...estimateFields,
  });

  return results;
}

function applyErrorContextForUsage(
  results: Map<TokenMetrics, CostContext>,
  usage: UsageStats,
  errorContext: CostContext,
): void {
  for (const sample of getTokenMetricSamples(usage)) {
    results.set(sample.name, errorContext);
  }
}

function setCombinedCostContext(
  results: Map<TokenMetrics, CostContext>,
  metric: TokenMetrics,
  detailResults: Array<{ success: boolean; costContext: CostContext }>,
  pricingModel: PricingModel,
  costMetadata: Record<string, unknown>,
): void {
  const estimatedCosts = detailResults
    .map(result => result.costContext.estimatedCost)
    .filter((value): value is number => typeof value === 'number');
  const hasFailedCost = detailResults.some(result => !result.success);
  results.set(metric, {
    provider: pricingModel.provider,
    model: pricingModel.model,
    ...(estimatedCosts.length > 0 && { estimatedCost: estimatedCosts.reduce((sum, value) => sum + value, 0) }),
    ...(estimatedCosts.length > 0 && { costUnit: pricingModel.currency }),
    costMetadata: hasFailedCost ? { ...costMetadata, error: 'partial_cost' } : { ...costMetadata },
  });
}

function setAggregateCostContext(args: {
  results: Map<TokenMetrics, CostContext>;
  totalMetric: TokenMetrics;
  fallbackMeter: PricingMeter;
  totalTokenCount: number | undefined;
  detailResults: Array<{ success: boolean; costContext: CostContext }>;
  pricingModel: PricingModel;
  pricingTier: PricingTier;
  costMetadata: Record<string, unknown>;
}): void {
  const {
    results,
    totalMetric,
    fallbackMeter,
    totalTokenCount,
    detailResults,
    pricingModel,
    pricingTier,
    costMetadata,
  } = args;
  if (totalTokenCount == null) {
    return;
  }

  const successfulDetailCosts = detailResults
    .filter(result => result.success)
    .map(result => result.costContext.estimatedCost)
    .filter((value): value is number => typeof value === 'number');

  if (successfulDetailCosts.length > 0) {
    const hasFailedDetailCost = detailResults.some(result => !result.success);
    results.set(totalMetric, {
      provider: pricingModel.provider,
      model: pricingModel.model,
      estimatedCost: successfulDetailCosts.reduce((sum, value) => sum + value, 0),
      costUnit: pricingModel.currency,
      costMetadata: hasFailedDetailCost ? { ...costMetadata, error: 'partial_cost' } : { ...costMetadata },
    });
    return;
  }

  const fallbackResult = estimateCostForMeter({
    meter: fallbackMeter,
    tokenCount: totalTokenCount,
    pricingModel,
    pricingTier,
    costMetadata,
  });
  results.set(totalMetric, fallbackResult.costContext);
}

function estimateCostForMeter(args: {
  pricingModel: PricingModel;
  pricingTier: PricingTier;
  meter: PricingMeter;
  tokenCount: number;
  costMetadata: Record<string, unknown>;
}): {
  success: boolean;
  costContext: CostContext;
} {
  const { pricingModel, pricingTier, meter, tokenCount, costMetadata } = args;
  const costContext: CostContext = {
    provider: pricingModel.provider,
    model: pricingModel.model,
  };
  const pricePerUnit = pricingTier.rates[meter];
  if (typeof pricePerUnit !== 'number') {
    return {
      success: false,
      costContext: {
        ...costContext,
        costMetadata: { ...costMetadata, error: 'no_pricing_for_usage_type' },
      },
    };
  }

  return {
    success: true,
    costContext: {
      ...costContext,
      estimatedCost: tokenCount * pricePerUnit,
      costUnit: pricingModel.currency,
      costMetadata: { ...costMetadata },
    },
  };
}
