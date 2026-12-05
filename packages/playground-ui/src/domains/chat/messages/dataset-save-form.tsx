import { useState } from 'react';
import type { DatasetSaveContextValue, DatasetSaveItem } from '../context/dataset-save-context-value';
import type { DatasetSaveDraft } from './dataset-save-dialog';
import { DatasetPickerSaving } from '@/domains/datasets/components/dataset-picker-saving';
import { CodeEditor } from '@/ds/components/CodeEditor';
import { DialogAction, DialogBody, DialogCancel, DialogFooter } from '@/ds/components/Dialog';
import { Field, FieldLabel } from '@/ds/components/Field';
import { toast } from '@/utils/toast';

export interface DatasetSaveFormProps extends Pick<DatasetSaveContextValue, 'renderPicker' | 'isListedDataset'> {
  /** The JSON the fields start from; the form mounts afresh each time the dialog opens. */
  draft: DatasetSaveDraft;
  saving: boolean;
  onSave: (datasetId: string, item: DatasetSaveItem) => void;
}

/**
 * The dialog's fields: the host's dataset picker, then the input and ground truth JSON. The form keeps the
 * dialog's pick, so each dialog starts without one.
 */
export function DatasetSaveForm({ draft, renderPicker, isListedDataset, saving, onSave }: DatasetSaveFormProps) {
  const [pickedDatasetId, setPickedDatasetId] = useState('');
  const [input, setInput] = useState(draft.input);
  const [groundTruth, setGroundTruth] = useState(draft.groundTruth);
  const destination = isListedDataset(pickedDatasetId) ? pickedDatasetId : undefined;

  return (
    <>
      <DialogBody>
        <DatasetPickerSaving saving={saving}>
          {renderPicker({ datasetId: pickedDatasetId, onDatasetIdChange: setPickedDatasetId })}
        </DatasetPickerSaving>

        <Field>
          <FieldLabel>Input (JSON)</FieldLabel>
          <CodeEditor
            value={input}
            onChange={setInput}
            showCopyButton={false}
            className="max-h-60 min-h-30 overflow-auto"
          />
        </Field>

        <Field>
          <FieldLabel>Ground Truth (JSON, optional)</FieldLabel>
          <CodeEditor
            value={groundTruth}
            onChange={setGroundTruth}
            showCopyButton={false}
            className="max-h-40 min-h-20 overflow-auto"
          />
        </Field>
      </DialogBody>
      <DialogFooter>
        <DialogCancel>Cancel</DialogCancel>
        <DialogAction
          onConfirm={() => {
            const item = parseDraft({ input, groundTruth });
            if (destination && item) onSave(destination, item);
          }}
          disabled={!destination}
        >
          Save item
        </DialogAction>
      </DialogFooter>
    </>
  );
}

/** The draft's fields parsed, or `undefined` once a toast said which one is not JSON. */
function parseDraft({ input, groundTruth }: DatasetSaveDraft): DatasetSaveItem | undefined {
  let item: DatasetSaveItem;
  try {
    item = { input: JSON.parse(input) };
  } catch {
    toast.error('Input must be valid JSON');
    return undefined;
  }
  if (!groundTruth.trim()) return { ...item, groundTruth: undefined };
  try {
    return { ...item, groundTruth: JSON.parse(groundTruth) };
  } catch {
    toast.error('Ground Truth must be valid JSON');
    return undefined;
  }
}
