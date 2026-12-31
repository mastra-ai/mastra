import { scoreAsDatasetItemValues } from '../score-as-dataset-item';
import type { ScoreDataPanelDatasetDialogArgs } from '../score-data-panel-view';
import { StudioSaveAsDatasetItemDialog } from '@/domains/datasets/components/__tests__/studio-save-as-dataset-item-dialog';

/** A score saved as a dataset item, as Studio composes it: the score's values prefill Studio's save-as dialog. */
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
