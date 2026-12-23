import type { CostContext, UsageStats } from '@mastra/core/observability';
import type tracer from 'dd-trace';

type DatadogAnnotationMetrics = tracer.llmobs.AnnotationOptions['metrics'];

export function formatUsageMetrics(
  usage?: UsageStats,
  costContext?: CostContext,
): DatadogAnnotationMetrics | undefined {
  const result: DatadogAnnotationMetrics = {};

  // The provider's charge replaces Datadog's price estimate. A zero charge is
  // skipped, because AI Gateway reports 0 for bring-your-own-key calls.
  if (
    costContext?.costMetadata?.source === 'provider_reported' &&
    costContext.costUnit === 'USD' &&
    typeof costContext.estimatedCost === 'number' &&
    Number.isFinite(costContext.estimatedCost) &&
    costContext.estimatedCost > 0
  ) {
    result.total_cost = costContext.estimatedCost;
  }

  if (!usage) return Object.keys(result).length > 0 ? result : undefined;

  const inputTokens = usage.inputTokens;
  if (inputTokens !== undefined) result.inputTokens = inputTokens;

  const outputTokens = usage.outputTokens;
  if (outputTokens !== undefined) result.outputTokens = outputTokens;

  if (inputTokens !== undefined && outputTokens !== undefined) {
    result.totalTokens = inputTokens + outputTokens;
  }

  if (usage?.outputDetails?.reasoning !== undefined) {
    result.reasoningOutputTokens = usage.outputDetails.reasoning;
  }

  const cacheReadTokens = usage?.inputDetails?.cacheRead;
  if (cacheReadTokens !== undefined) {
    result.cacheReadTokens = cacheReadTokens;
  }

  const cacheWriteTokens = usage?.inputDetails?.cacheWrite;
  if (cacheWriteTokens !== undefined) {
    result.cacheWriteTokens = cacheWriteTokens;
  }

  return Object.keys(result).length > 0 ? result : undefined;
}
