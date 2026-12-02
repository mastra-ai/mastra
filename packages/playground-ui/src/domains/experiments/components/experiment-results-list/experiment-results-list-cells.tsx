import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';
import { formatCostValue, formatTokenCount, totalTokens } from '../comparison/comparison-metric-format';
import type { ExperimentResultsListItem } from './experiment-results-list-types';
import { Badge } from '@/ds/components/Badge';
import { DataList } from '@/ds/components/DataList';
import { Skeleton } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { IconGauge } from '@/ds/icons/central/IconGauge';
import { Icon } from '@/ds/icons/Icon';
import { ScorersIcon } from '@/ds/icons/ScorersIcon';
import { useLinkComponent } from '@/lib/framework';

/** The first of a result's inline scores, with how many more it has. */
export function ScoresSummary({ scores }: { scores: ExperimentResultsListItem['scores'] }) {
  const values = Array.isArray(scores)
    ? scores.map(s => s.score).filter((v): v is number => v != null)
    : Object.values(scores ?? {});
  const [first] = values;
  if (first === undefined) {
    return (
      <Txt variant="meta" tone="faint">
        —
      </Txt>
    );
  }
  return (
    <div className="flex items-center gap-1">
      <Icon size="xs" className="text-muted-foreground">
        <IconGauge />
      </Icon>
      <Txt variant="meta" tone="muted" font="mono">
        {first.toFixed(2)}
      </Txt>
      {values.length > 1 && <Badge>+{values.length - 1}</Badge>}
    </div>
  );
}

export interface UsageCellProps {
  resultId: string;
  /** Token usage and cost of the run's trace; a result without a trace shows a dash. */
  usage?: Pick<ExperimentItemUsage, 'inputTokens' | 'outputTokens' | 'estimatedCost' | 'costUnit'>;
}

/** The estimated cost of a run. */
export function CostCell({ resultId, usage }: UsageCellProps) {
  return (
    <DataList.Cell className="text-muted-foreground tabular-nums" data-testid={`result-cost-${resultId}`}>
      {formatCostValue(usage?.estimatedCost, usage?.costUnit)}
    </DataList.Cell>
  );
}

/** The input plus output tokens of a run. */
export function TokensCell({ resultId, usage }: UsageCellProps) {
  return (
    <DataList.Cell className="text-muted-foreground tabular-nums" data-testid={`result-tokens-${resultId}`}>
      {formatTokenCount(totalTokens(usage))}
    </DataList.Cell>
  );
}

/** A cost or tokens cell while the host loads the results' usage. */
export function UsageCellSkeleton() {
  return (
    <DataList.Cell>
      <span role="status" aria-label="Loading usage" className="flex w-full">
        <Skeleton className="h-3 w-10" />
      </span>
    </DataList.Cell>
  );
}

/** A scorer column's header: links to the scorer page. */
export function ScorerHeader({ scorerId }: { scorerId: string }) {
  const { Link, paths } = useLinkComponent();
  return (
    <DataList.TopCell>
      <Link
        href={paths.scorerLink(scorerId)}
        className="flex min-w-0 items-center gap-1.5 hover:underline [&>svg]:size-icon-sm [&>svg]:shrink-0"
      >
        <ScorersIcon />
        <span className="min-w-0 truncate">{scorerId}</span>
      </Link>
    </DataList.TopCell>
  );
}
