import { Badge } from '@mastra/playground-ui/components/Badge';
import { SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import { IconServer1 } from '@mastra/playground-ui/icons/central/IconServer1';
import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { focusRing } from '@mastra/playground-ui/primitives/transitions';
import { cn } from '@mastra/playground-ui/utils/cn';
import { useDataset } from '@mastra/react/hooks/datasets';
import { useComparedExperimentIds } from './use-compared-experiment-ids';

/** The compared dataset, as a badge linking to it. Falls back to its id when it cannot be loaded. */
function LoadedCompareDatasetBadge({ datasetId }: { datasetId: string }) {
  const { Link, paths } = useLinkComponent();
  const { data: dataset, isPending } = useDataset({ datasetId });
  if (isPending) {
    return (
      <Badge size="md" icon={<IconServer1 />} role="status" aria-label="Loading dataset">
        <SkeletonText className="w-24" />
      </Badge>
    );
  }

  const name = dataset?.name || datasetId;

  return (
    <Link
      href={paths.datasetLink(datasetId)}
      aria-label={`Open dataset ${name}`}
      className={cn('flex max-w-64 min-w-0 rounded-[7px] hover:brightness-110', focusRing)}
    >
      <Badge size="md" icon={<IconServer1 />} className="max-w-full min-w-0">
        <span className="min-w-0 truncate">{name}</span>
      </Badge>
    </Link>
  );
}

export function CompareDatasetBadge() {
  const { datasetId } = useComparedExperimentIds();
  if (!datasetId) return null;
  return <LoadedCompareDatasetBadge datasetId={datasetId} />;
}
