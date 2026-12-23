'use client';

import { useExperimentResultPanel } from './experiment-result-panel-context';
import { Button } from '@/ds/components/Button';
import { IconClipboard2 } from '@/ds/icons/central/IconClipboard2';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

export interface ExperimentResultPanelRequestReviewProps {
  /** Flags the result for review; the button holds still until it settles. */
  onRequestReview: (resultId: string) => Promise<unknown>;
}

/** "Request review", for a result not yet in the review pipeline. */
export function ExperimentResultPanelRequestReview({ onRequestReview }: ExperimentResultPanelRequestReviewProps) {
  const { result } = useExperimentResultPanel();
  const request = usePendingAction(onRequestReview, {
    onError: error =>
      toast.error(`Failed to request review: ${error instanceof Error ? error.message : 'Unknown error'}`),
  });
  if (result.status === 'needs-review' || result.status === 'complete') return null;
  return (
    <Button
      size="sm"
      variant="primary"
      disabled={request.isRunning}
      onClick={() => void request.run(result.id)}
      icon={<IconClipboard2 />}
    >
      Request review
    </Button>
  );
}
