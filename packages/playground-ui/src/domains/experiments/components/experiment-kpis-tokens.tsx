import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';
import { formatTokenCount, totalTokens } from './comparison/comparison-metric-format';
import { KpiCard } from '@/ds/components/KpiCard';
import { IconHashtag } from '@/ds/icons/central/IconHashtag';

/** The run's tokens, input and output together. */
export function ExperimentKpisTokens({ usage }: { usage: ExperimentItemUsage }) {
  const tokens = totalTokens(usage);
  return (
    <KpiCard
      label="Total tokens"
      icon={<IconHashtag />}
      value={tokens === undefined ? '—' : formatTokenCount(tokens)}
    />
  );
}
