import { scoreAsDatasetItemValues } from '@mastra/playground-ui/domains/scores';
import type { ScoreDataPanelDatasetDialogArgs } from '@mastra/playground-ui/domains/scores';
import { StudioSaveAsDatasetItemDialog } from '@/domains/datasets/components/save-as/studio-save-as-dataset-item-dialog';

/** Saves a score as a dataset item: the score's values prefill Studio's save-as dialog. */
export function StudioScoreAsItemDialog({ score, isOpen, onClose, depth }: ScoreDataPanelDatasetDialogArgs) {
  return (
    <StudioSaveAsDatasetItemDialog
      {...scoreAsDatasetItemValues(score)}
      isOpen={isOpen}
      onClose={onClose}
      depth={depth}
    />
  );
}
