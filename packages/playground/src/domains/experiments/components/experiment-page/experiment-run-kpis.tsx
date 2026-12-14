import type { DatasetExperiment } from '@mastra/client-js';
import { ExperimentKpis } from '@mastra/playground-ui/domains/experiments';
import { useScoresByExperimentId } from '@mastra/react/hooks/datasets';
import { useExperimentsItemUsage } from '@mastra/react/hooks/experiments';

type SettledExperiment = Pick<
  DatasetExperiment,
  'id' | 'status' | 'targetType' | 'startedAt' | 'completedAt' | 'createdAt'
>;

/** The run's usage totals: the same request as the results' usage, so the totals match the rows. */
function useRunUsage(experiment: SettledExperiment) {
  const { data, error } = useExperimentsItemUsage({
    experiments: [{ id: experiment.id, status: experiment.status }],
    supportsMetrics: true,
  });
  const usage = data[experiment.id];
  return { summary: usage?.summary ?? {}, judge: usage?.judge ?? {}, isPending: !usage && !error };
}

function CostKpi({ experiment }: { experiment: SettledExperiment }) {
  const { summary, isPending } = useRunUsage(experiment);
  if (isPending) return <ExperimentKpis.CostSkeleton targetType={experiment.targetType} />;
  return <ExperimentKpis.Cost usage={summary} targetType={experiment.targetType} />;
}

function JudgeCostKpi({ experiment }: { experiment: SettledExperiment }) {
  const { judge, isPending } = useRunUsage(experiment);
  if (isPending) return <ExperimentKpis.JudgeCostSkeleton />;
  return <ExperimentKpis.JudgeCost usage={judge} />;
}

function TokensKpi({ experiment }: { experiment: SettledExperiment }) {
  const { summary, isPending } = useRunUsage(experiment);
  if (isPending) return <ExperimentKpis.TokensSkeleton />;
  return <ExperimentKpis.Tokens usage={summary} />;
}

function AvgScoreKpi({ experiment }: { experiment: SettledExperiment }) {
  const { data, isPending } = useScoresByExperimentId({
    experimentId: experiment.id,
    experimentStatus: experiment.status,
  });
  if (isPending) return <ExperimentKpis.AvgScoreSkeleton />;
  return <ExperimentKpis.AvgScore scoresByItemId={data ?? {}} />;
}

export interface ExperimentRunKpisProps {
  /** A run that completed or failed: its usage, metrics and scores are only read once it settles. */
  experiment: SettledExperiment;
  /** Adds the cost, judge cost and tokens cards; false when the observability store cannot serve metrics. */
  supportsMetrics: boolean;
}

/** The run's headline numbers. Each card reads its own records and shows its skeleton until they arrive. */
export function ExperimentRunKpis({ experiment, supportsMetrics }: ExperimentRunKpisProps) {
  return (
    <ExperimentKpis>
      {supportsMetrics && <CostKpi experiment={experiment} />}
      {supportsMetrics && <JudgeCostKpi experiment={experiment} />}
      <ExperimentKpis.RunDuration experiment={experiment} />
      {supportsMetrics && <TokensKpi experiment={experiment} />}
      <AvgScoreKpi experiment={experiment} />
    </ExperimentKpis>
  );
}
