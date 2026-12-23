'use client';

import { ExperimentResultsTagPicker } from '../experiment-results-tag-picker';
import { useExperimentResultPanel } from './experiment-result-panel-context';
import { ComputedTag } from '@/domains/observability';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

export function ExperimentResultPanelEditableTags({
  tags,
  onTagsChange,
  tagVocabulary,
}: {
  tags: string[];
  onTagsChange: (tags: string[]) => Promise<unknown>;
  tagVocabulary: string[];
}) {
  const { result } = useExperimentResultPanel();
  const tagging = usePendingAction(onTagsChange, {
    onError: error => toast.error(`Failed to update tags: ${error instanceof Error ? error.message : 'Unknown error'}`),
  });
  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5">
      {tags.map(tag => (
        <ComputedTag key={tag} value={tag} className="gap-1 pr-1">
          {tag}
          <button
            type="button"
            aria-label={`Remove tag ${tag}`}
            disabled={tagging.isRunning}
            onClick={() => void tagging.run(tags.filter(t => t !== tag))}
            className="cursor-pointer rounded-sm hover:opacity-70 disabled:opacity-50"
          >
            <IconCrossMedium className="size-icon-xs" />
          </button>
        </ComputedTag>
      ))}
      <ExperimentResultsTagPicker
        selectedResults={[result]}
        vocabulary={tagVocabulary}
        onAddTag={tag => void tagging.run([...tags, tag])}
        disabled={tagging.isRunning}
        variant="ghost"
      />
    </div>
  );
}
