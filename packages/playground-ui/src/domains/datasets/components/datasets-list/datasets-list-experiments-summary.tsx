import type { DatasetRecord } from '@mastra/client-js';
import { useContext } from 'react';
import type { SyntheticEvent } from 'react';
import { DatasetsListRowModeContext } from './datasets-list-context';
import { summarizeExperiments } from './helpers';
import type { DatasetExperimentRef, DatasetExperimentsSummary } from './helpers';
import { Badge } from '@/ds/components/Badge';
import type { BadgeVariant } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { DataList } from '@/ds/components/DataList';
import { useLinkComponent } from '@/lib/framework';

export interface DatasetsListExperimentsSummaryProps {
  dataset: DatasetRecord;
  /** The experiments the host loaded; the dataset's own are counted. */
  experiments: DatasetExperimentRef[];
}

function badgeVariant(successPct: number): BadgeVariant {
  if (successPct >= 70) return 'success';
  if (successPct >= 40) return 'warning';
  return 'destructive';
}

const stopPropagation = (event: SyntheticEvent) => event.stopPropagation();

function SummaryBadge({ summary }: { summary: Required<DatasetExperimentsSummary> }) {
  return (
    <Badge variant={badgeVariant(summary.successPct)} size="sm">
      {summary.count} ({summary.successPct}%)
    </Badge>
  );
}

/**
 * How many experiments ran on the dataset and which share completed. In a navigating row it links to the
 * experiments of the dataset; in a selecting row it stays plain text.
 */
export function DatasetsListExperimentsSummary({ dataset, experiments }: DatasetsListExperimentsSummaryProps) {
  const mode = useContext(DatasetsListRowModeContext);
  const { Link } = useLinkComponent();
  const { count, successPct } = summarizeExperiments(dataset.id, experiments);

  if (successPct === undefined) {
    return <DataList.Cell>{mode === 'select' && <span className="text-subtle-foreground">—</span>}</DataList.Cell>;
  }

  const badge = <SummaryBadge summary={{ count, successPct }} />;
  if (mode === 'select') return <DataList.Cell>{badge}</DataList.Cell>;

  return (
    <Button
      render={<Link href={`/experiments?dataset=${dataset.id}`} />}
      variant="ghost"
      size="sm"
      className="size-full rounded-lg p-0!"
      onClick={stopPropagation}
    >
      {badge}
    </Button>
  );
}
