'use client';

import { useExperimentResultPanel } from './experiment-result-panel-context';
import { Button } from '@/ds/components/Button';
import { TraceIcon } from '@/ds/icons/TraceIcon';

/** Opens the result's trace. Renders nothing when the run recorded no trace. */
export function ExperimentResultPanelTraceButton({ onClick }: { onClick: (traceId: string) => void }) {
  const { result } = useExperimentResultPanel();
  const { traceId } = result;
  if (!traceId) return null;
  return (
    <Button size="icon-sm" variant="ghost" onClick={() => onClick(traceId)} tooltip="See trace" aria-label="See trace">
      <TraceIcon />
    </Button>
  );
}
