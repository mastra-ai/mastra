import type { DatasetExperimentsSummary } from './helpers';
import { Badge } from '@/ds/components/Badge';
import type { BadgeVariant } from '@/ds/components/Badge';

export function DatasetsListSummaryBadge({ summary }: { summary: Required<DatasetExperimentsSummary> }) {
  return (
    <Badge variant={badgeVariant(summary.successPct)} size="sm">
      {summary.count} ({summary.successPct}%)
    </Badge>
  );
}

function badgeVariant(successPct: number): BadgeVariant {
  if (successPct >= 70) return 'success';
  if (successPct >= 40) return 'warning';
  return 'destructive';
}
