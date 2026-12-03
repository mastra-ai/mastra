import type { DatasetExperimentResult } from '@mastra/client-js';
import { ExperimentResultsTagPicker } from './experiment-results-tag-picker';
import { Button } from '@/ds/components/Button';
import { IconClipboard2 } from '@/ds/icons/central/IconClipboard2';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

export interface ExperimentResultsBulkActionsProps {
  selectedResults: Array<Pick<DatasetExperimentResult, 'tags'>>;
  onClearSelection: () => void;
  /** Flags the selected results for review; the actions hold still until it settles, and a rejection is toasted. Hidden when absent. */
  onRequestReview?: () => Promise<unknown>;
  /** Adds a tag to the selected results; the actions hold still until it settles, and a rejection is toasted. Hidden when absent. */
  onAddTag?: (tag: string) => Promise<unknown>;
  tagVocabulary?: string[];
}

const noAction = async () => {};
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');

/** Selection count (a button clearing the selection once non-empty), plus the actions acting on the selected results. */
export function ExperimentResultsBulkActions({
  selectedResults,
  onClearSelection,
  onRequestReview,
  onAddTag,
  tagVocabulary = [],
}: ExperimentResultsBulkActionsProps) {
  const reviewRequest = usePendingAction(onRequestReview ?? noAction, {
    onError: error => toast.error(`Failed to request review: ${errorMessage(error)}`),
  });
  const tagging = usePendingAction(onAddTag ?? noAction, {
    onError: error => toast.error(`Failed to add tag: ${errorMessage(error)}`),
  });
  const busy = reviewRequest.isRunning || tagging.isRunning;
  const isEmpty = selectedResults.length === 0;

  return (
    <div className="flex min-h-8 items-center gap-2 whitespace-nowrap">
      <Button
        variant="ghost"
        size="sm"
        disabled={isEmpty}
        iconEnd={isEmpty ? undefined : <IconCrossMedium />}
        onClick={onClearSelection}
        tooltip={isEmpty ? undefined : 'Clear selection'}
        className="tabular-nums"
      >
        {selectedResults.length} selected
      </Button>
      {!isEmpty && onRequestReview && (
        <Button size="sm" disabled={busy} onClick={() => void reviewRequest.run()} icon={<IconClipboard2 />}>
          Request review
        </Button>
      )}
      {!isEmpty && onAddTag && (
        <ExperimentResultsTagPicker
          selectedResults={selectedResults}
          vocabulary={tagVocabulary}
          onAddTag={tag => void tagging.run(tag)}
          disabled={busy}
        />
      )}
    </div>
  );
}
