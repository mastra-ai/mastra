'use client';

import type { DatasetItem, UpdateDatasetItemParams } from '@mastra/client-js';
import { useDatasetItemDraft } from '../../hooks/use-dataset-item-draft';
import { parseJsonField, parseObjectField, parseToolMocksField, parseTrajectoryField } from '../../utils/item-fields';
import type { ItemFieldError } from '../../utils/item-fields';
import { DatasetItemFields } from '../dataset-item-fields-compound';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

/** What an edit changes on an item; the host adds which dataset and item it is. */
export type DatasetItemChanges = Omit<UpdateDatasetItemParams, 'datasetId' | 'itemId'>;

interface ItemDraft {
  input: string;
  groundTruth: string;
  metadata: string;
  trajectory: string;
  toolMocks: string;
  requestContext: string;
}

/** An absent value leaves the editor empty; any other, `false` and `0` included, shows as JSON. */
const toText = (value: unknown) => (value == null ? '' : JSON.stringify(value, null, 2));

const draftOf = (item: DatasetItem): ItemDraft => ({
  input: JSON.stringify(item.input, null, 2),
  groundTruth: toText(item.groundTruth),
  metadata: toText(item.metadata),
  trajectory: toText(item.expectedTrajectory),
  toolMocks: item.toolMocks?.length ? JSON.stringify(item.toolMocks, null, 2) : '',
  requestContext: toText(item.requestContext),
});

/** The changes to save, or the first field that cannot be sent. A blank trajectory or tool mocks clears them. */
function parseDraft(draft: ItemDraft): { changes: DatasetItemChanges } | { error: ItemFieldError } {
  const input = parseJsonField('input', draft.input, 'Input', { required: true });
  if ('error' in input) return input;
  const groundTruth = parseJsonField('groundTruth', draft.groundTruth, 'Ground truth');
  if ('error' in groundTruth) return groundTruth;
  const metadata = parseObjectField('metadata', draft.metadata, 'Metadata');
  if ('error' in metadata) return metadata;
  const trajectory = parseTrajectoryField(draft.trajectory);
  if ('error' in trajectory) return trajectory;
  const toolMocks = parseToolMocksField(draft.toolMocks);
  if ('error' in toolMocks) return toolMocks;
  const requestContext = parseObjectField('requestContext', draft.requestContext, 'Request context');
  if ('error' in requestContext) return requestContext;

  return {
    changes: {
      input: input.value,
      groundTruth: groundTruth.value,
      metadata: metadata.value,
      // Leaving these out would keep the saved ones: a blank editor clears them instead.
      expectedTrajectory: trajectory.value ?? null,
      toolMocks: toolMocks.value ?? [],
      requestContext: requestContext.value,
    },
  };
}

export interface DatasetItemEditFormProps {
  item: DatasetItem;
  /** Saves the changes. The form shows its progress, and the schema errors of a rejection on their fields. */
  onSave: (changes: DatasetItemChanges) => Promise<void>;
  /** Leaves the form, after a save or a cancel. */
  onDone: () => void;
}

/** Edits a dataset item's payloads as JSON. */
export function DatasetItemEditForm({ item, onSave, onDone }: DatasetItemEditFormProps) {
  const { draft, edit, errors, refuse, showApiErrors } = useDatasetItemDraft(() => draftOf(item));
  const saving = usePendingAction(onSave, {
    onError: error => {
      if (showApiErrors(error)) return;
      toast.error(`Failed to update item: ${error instanceof Error ? error.message : 'Unknown error'}`);
    },
  });

  const save = async () => {
    const parsed = parseDraft(draft);
    if ('error' in parsed) return refuse(parsed.error);
    if (await saving.run(parsed.changes)) {
      toast.success('Item updated successfully');
      onDone();
    }
  };

  return (
    <>
      <div className="mb-4">
        <Txt as="h3" variant="heading" className="flex items-center gap-2">
          <IconPencil className="size-icon-lg" /> Edit Item
        </Txt>
      </div>

      <div className="space-y-6">
        <DatasetItemFields errors={errors}>
          <DatasetItemFields.Input value={draft.input} onChange={edit('input')} className="min-h-30" />
          <DatasetItemFields.GroundTruth
            value={draft.groundTruth}
            onChange={edit('groundTruth')}
            className="min-h-25"
          />
          <DatasetItemFields.Trajectory value={draft.trajectory} onChange={edit('trajectory')} />
          <DatasetItemFields.ToolMocks
            value={draft.toolMocks}
            onChange={edit('toolMocks')}
            description='Ordered static mocks served in place of executing the tool. Each entry is { "toolName", "args", "output" }. Calling a mocked tool with non-matching args fails the item; unmocked tools run live.'
            className="min-h-25"
          />
          <DatasetItemFields.RequestContext value={draft.requestContext} onChange={edit('requestContext')} />
          <DatasetItemFields.Metadata value={draft.metadata} onChange={edit('metadata')} />
        </DatasetItemFields>

        <div className="flex gap-2 pt-4">
          <Button
            icon={<IconCheckmark2Medium />}
            variant="primary"
            onClick={() => void save()}
            loading={saving.isRunning}
          >
            Save changes
          </Button>
          <Button icon={<IconCrossMedium />} onClick={onDone} disabled={saving.isRunning}>
            Cancel
          </Button>
        </div>
      </div>
    </>
  );
}
