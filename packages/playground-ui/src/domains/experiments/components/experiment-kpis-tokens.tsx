import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';
import { formatTokenCount, totalTokens } from './comparison/comparison-metric-format';
import { KpiCard } from '@/domains/metrics/components';
import { Metadata } from '@/ds/components/Metadata';
import { IconHashtag } from '@/ds/icons/central/IconHashtag';

/** The run's tokens, split into input and output. */
export function ExperimentKpisTokens({ usage }: { usage: ExperimentItemUsage }) {
  const tokens = totalTokens(usage);
  const detail =
    usage.inputTokens === undefined && usage.outputTokens === undefined ? (
      'input + output'
    ) : (
      <Metadata singleLine>
        <Metadata.Item>{formatTokenCount(usage.inputTokens ?? 0)} in</Metadata.Item>
        <Metadata.Item>{formatTokenCount(usage.outputTokens ?? 0)} out</Metadata.Item>
      </Metadata>
    );
  return (
    <KpiCard
      label="Total tokens"
      icon={IconHashtag}
      value={tokens === undefined ? '—' : formatTokenCount(tokens)}
      detail={detail}
    />
  );
}

/** The tokens card while the host waits for the run's usage. */
export const ExperimentKpisTokensSkeleton = () => (
  <KpiCard label="Total tokens" icon={IconHashtag} value="—" isLoading />
);
