'use client';

import { useDatasetItemDraft } from '../hooks/use-dataset-item-draft';
import type { ItemFieldError } from '../utils/item-fields';
import { parseJsonField, parseToolMocksField, parseTrajectoryField } from '../utils/item-fields';
import { DatasetItemFields } from './dataset-item-fields-compound';
import { DatasetPickerSaving } from './dataset-picker-saving';
import type { SaveAsDatasetItemDialogProps, SavedItem } from './save-as-dataset-item-dialog-types';
import { Button } from '@/ds/components/Button';
import { Form } from '@/ds/components/Form';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

type SaveAsValues = { input: string; groundTruth: string; trajectory: string; toolMocks: string };

type SaveAsFormProps = Pick<
  SaveAsDatasetItemDialogProps,
  'initialValues' | 'source' | 'picker' | 'onClose' | 'datasetId' | 'onAdd'
>;

/** The item's editors, seeded from the initial values each time the panel opens. */
export function SaveAsDatasetItemForm({ initialValues, source, picker, onClose, datasetId, onAdd }: SaveAsFormProps) {
  const { draft, edit, errors, refuse, showApiErrors } = useDatasetItemDraft<SaveAsValues>(() => ({
    input: initialValues.input,
    groundTruth: initialValues.groundTruth,
    trajectory: initialValues.trajectory ?? '',
    toolMocks: initialValues.toolMocks ?? '',
  }));
  const saving = usePendingAction(onAdd, {
    onError: error => {
      if (showApiErrors(error)) return;
      toast.error(`Failed to save item: ${error instanceof Error ? error.message : 'Unknown error'}`);
    },
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!datasetId) return;
    const parsed = parseItem(draft);
    if ('error' in parsed) return refuse(parsed.error);
    // The source is passed through as is; it is not editable here.
    if (await saving.run(datasetId, source ? { ...parsed.item, source } : parsed.item)) onClose();
  };

  return (
    <Form onSubmit={handleSubmit}>
      <DatasetPickerSaving saving={saving.isRunning}>{picker}</DatasetPickerSaving>

      <DatasetItemFields errors={errors}>
        <DatasetItemFields.Input value={draft.input} onChange={edit('input')} className="min-h-30" />
        <DatasetItemFields.GroundTruth value={draft.groundTruth} onChange={edit('groundTruth')} />
        <DatasetItemFields.Trajectory value={draft.trajectory} onChange={edit('trajectory')} />
        <DatasetItemFields.ToolMocks value={draft.toolMocks} onChange={edit('toolMocks')} />
      </DatasetItemFields>

      <div className="flex justify-end gap-2 pt-4">
        <Button icon={<IconCrossMedium />} type="button" onClick={onClose}>
          Cancel
        </Button>
        <Button
          icon={<IconCheckmark2Medium />}
          type="submit"
          variant="default"
          disabled={!datasetId}
          loading={saving.isRunning}
        >
          Save item
        </Button>
      </div>
    </Form>
  );
}

/** The item to save, or the first field that cannot be sent. */
function parseItem(values: SaveAsValues): { item: SavedItem } | { error: ItemFieldError } {
  const input = parseJsonField('input', values.input, 'Input', { required: true });
  if ('error' in input) return input;
  const groundTruth = parseJsonField('groundTruth', values.groundTruth, 'Ground truth');
  if ('error' in groundTruth) return groundTruth;
  const trajectory = parseTrajectoryField(values.trajectory);
  if ('error' in trajectory) return trajectory;
  const toolMocks = parseToolMocksField(values.toolMocks);
  if ('error' in toolMocks) return toolMocks;
  return {
    item: {
      input: input.value,
      groundTruth: groundTruth.value,
      expectedTrajectory: trajectory.value ?? undefined,
      toolMocks: toolMocks.value,
    },
  };
}
