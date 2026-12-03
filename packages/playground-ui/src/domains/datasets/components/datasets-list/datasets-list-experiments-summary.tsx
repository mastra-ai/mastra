import type { DatasetRecord } from '@mastra/client-js';
import { useContext } from 'react';
import type { SyntheticEvent } from 'react';
import { DatasetsListRowModeContext } from './datasets-list-context';
import { DatasetsListSummaryBadge } from './datasets-list-summary-badge';
import { summarizeExperiments } from './helpers';
import type { DatasetExperimentRef } from './helpers';
import { Button } from '@/ds/components/Button';
import { DataList } from '@/ds/components/DataList';
import { SkeletonText } from '@/ds/components/Skeleton';
import { useLinkComponent } from '@/lib/framework';

export interface DatasetsListExperimentsSummaryProps {
  dataset: DatasetRecord;
  /** The experiments the host loaded; the dataset's own are counted. */
  experiments: DatasetExperimentRef[];
}

const stopPropagation = (event: SyntheticEvent) => event.stopPropagation();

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

  const badge = <DatasetsListSummaryBadge summary={{ count, successPct }} />;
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

/** The Experiments cell while the host loads the experiments. */
export function DatasetsListExperimentsSummarySkeleton({ dataset }: { dataset: DatasetRecord }) {
  return (
    <DataList.Cell role="status" aria-label={`Loading experiment summary for ${dataset.name}`}>
      <SkeletonText className="w-16" />
    </DataList.Cell>
  );
}
