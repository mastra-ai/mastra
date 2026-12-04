import { Badge } from '@/ds/components/Badge';
import { getTraceOutcomeBadge } from '@/ds/components/DataList/TracesDataList/trace-outcome';
import type { TraceOutcomeBadge } from '@/ds/components/DataList/TracesDataList/trace-outcome';
import { Shimmer } from '@/ds/components/Shimmer';

export type TraceStatusValueStatus = 'success' | 'error' | 'running';

const STATUS_BADGES: Record<TraceStatusValueStatus, TraceOutcomeBadge> = {
  success: { label: 'Success', variant: 'success' },
  error: { label: 'Error', variant: 'destructive' },
  running: { label: 'Running', variant: 'neutral' },
};

export interface TraceStatusValueProps {
  status: TraceStatusValueStatus;
  /**
   * How the run ended, as its runtime recorded it. It wins over `status`: a run that was blocked, hit a
   * limit or was aborted ends without an error.
   */
  outcome?: string | null;
}

function getStatusBadge(status: TraceStatusValueStatus, outcome: string | null | undefined): TraceOutcomeBadge {
  const recorded = outcome?.toLowerCase();
  if (recorded === 'success' || recorded === 'error') return STATUS_BADGES[recorded];
  // Any other outcome reads as the trace list's Outcome column shows it, an unknown one as recorded.
  if (outcome) return getTraceOutcomeBadge(outcome);
  return STATUS_BADGES[status];
}

export function TraceStatusValue({ status, outcome }: TraceStatusValueProps) {
  const { label, variant } = getStatusBadge(status, outcome);
  return (
    <Badge variant={variant} emphasis="subtle">
      <Shimmer active={status === 'running'}>{label}</Shimmer>
    </Badge>
  );
}
