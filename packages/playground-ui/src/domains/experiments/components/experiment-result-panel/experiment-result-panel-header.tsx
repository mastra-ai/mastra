'use client';

import type { ReactNode } from 'react';
import { useExperimentResultPanel } from './experiment-result-panel-context';
import { Button } from '@/ds/components/Button';
import { DataPanel } from '@/ds/components/DataPanel';
import { IconCircleCheck } from '@/ds/icons/central/IconCircleCheck';
import { IconClipboard2 } from '@/ds/icons/central/IconClipboard2';
import { IconLab } from '@/ds/icons/central/IconLab';
import { TraceIcon } from '@/ds/icons/TraceIcon';
import { usePendingAction } from '@/hooks/use-pending-action';
import { useLinkComponent } from '@/lib/framework';
import { toast } from '@/utils/toast';

/** The panel's header: the review actions on the left, then `ExperimentResultPanel.Actions` on the right. */
export function ExperimentResultPanelHeader({ children }: { children: ReactNode }) {
  return <DataPanel.Header>{children}</DataPanel.Header>;
}

/** The right-aligned header actions (experiment link, trace, navigation), then the close button. */
export function ExperimentResultPanelActions({ children }: { children?: ReactNode }) {
  const { onClose } = useExperimentResultPanel();
  return (
    <DataPanel.HeaderActions>
      {children}
      <DataPanel.CloseButton icon="x" onClick={onClose} />
    </DataPanel.HeaderActions>
  );
}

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

export interface ExperimentResultPanelMarkReviewedProps {
  /** Completes the review of the result; the button holds still until it settles. */
  onComplete: (resultId: string) => Promise<unknown>;
}

/** "Mark as reviewed", for a result waiting for review. */
export function ExperimentResultPanelMarkReviewed({ onComplete }: ExperimentResultPanelMarkReviewedProps) {
  const { result } = useExperimentResultPanel();
  const completion = usePendingAction(onComplete, {
    onError: error =>
      toast.error(`Failed to mark as reviewed: ${error instanceof Error ? error.message : 'Unknown error'}`),
  });
  if (result.status !== 'needs-review') return null;
  return (
    <Button
      size="sm"
      variant="primary"
      disabled={completion.isRunning}
      onClick={() => void completion.run(result.id)}
      icon={<IconCircleCheck />}
    >
      Mark as reviewed
    </Button>
  );
}

/** Links to the experiment that produced the result. */
export function ExperimentResultPanelExperimentLink({ href }: { href: string }) {
  const { Link } = useLinkComponent();
  return (
    <Button
      size="icon-sm"
      variant="ghost"
      render={<Link href={href} />}
      tooltip="See experiment"
      aria-label="See experiment"
    >
      <IconLab />
    </Button>
  );
}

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

export interface ExperimentResultPanelNavProps {
  onPrevious?: () => void;
  onNext?: () => void;
}

/** Steps to the previous or next result; a missing callback disables its direction. */
export function ExperimentResultPanelNav({ onPrevious, onNext }: ExperimentResultPanelNavProps) {
  return (
    <DataPanel.NextPrevNav
      onPrevious={onPrevious}
      onNext={onNext}
      previousLabel="Go to previous result"
      nextLabel="Go to next result"
    />
  );
}
