import { useState } from 'react';
import type { ReactNode } from 'react';
import { useDatasetSaveContext } from '../context/dataset-save-context-value';
import type { DatasetSaveItem } from '../context/dataset-save-context-value';
import { DatasetPickerSaving } from '@/domains/datasets/components/save-as-dataset-item-dialog-parts';
import { CodeEditor } from '@/ds/components/CodeEditor';
import {
  Dialog,
  DialogAction,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ds/components/Dialog';
import { Field, FieldLabel } from '@/ds/components/Field';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

/** The JSON the save form starts from. */
export interface DatasetSaveDraft {
  input: string;
  groundTruth: string;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');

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

interface DatasetSaveFormProps {
  /** The JSON the fields start from; the form mounts afresh each time the dialog opens. */
  draft: DatasetSaveDraft;
  picker: ReactNode;
  saving: boolean;
  /** Undefined until the host has a dataset to save into. */
  onSave?: (item: DatasetSaveItem) => void;
}

/** The dialog's fields: the host's dataset picker, then the input and ground truth JSON. */
function DatasetSaveForm({ draft, picker, saving, onSave }: DatasetSaveFormProps) {
  const [input, setInput] = useState(draft.input);
  const [groundTruth, setGroundTruth] = useState(draft.groundTruth);

  return (
    <>
      <DialogBody>
        <DatasetPickerSaving saving={saving}>{picker}</DatasetPickerSaving>

        <Field>
          <FieldLabel>Input (JSON)</FieldLabel>
          <CodeEditor value={input} onChange={setInput} showCopyButton={false} className="max-h-60 min-h-30" />
        </Field>

        <Field>
          <FieldLabel>Ground Truth (JSON, optional)</FieldLabel>
          <CodeEditor
            value={groundTruth}
            onChange={setGroundTruth}
            showCopyButton={false}
            className="max-h-40 min-h-20"
          />
        </Field>
      </DialogBody>
      <DialogFooter>
        <DialogCancel>Cancel</DialogCancel>
        <DialogAction
          onConfirm={() => {
            const item = parseDraft({ input, groundTruth });
            if (item) onSave?.(item);
          }}
          disabled={!onSave}
        >
          Save item
        </DialogAction>
      </DialogFooter>
    </>
  );
}

export interface DatasetSaveDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  draft: DatasetSaveDraft;
}

/** Saves a draft as a dataset item, into the dataset the user picks among the host's. */
export function DatasetSaveDialog({ open, onOpenChange, draft }: DatasetSaveDialogProps) {
  const save = useDatasetSaveContext();
  const saving = usePendingAction(
    async (datasetId: string, item: DatasetSaveItem) => {
      await save?.onSaveItem(datasetId, item);
      onOpenChange(false);
    },
    { onError: error => toast.error(`Failed to save item: ${errorMessage(error)}`) },
  );
  const datasetId = save?.datasetId;

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={saving.isRunning}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Save to Dataset</DialogTitle>
          <DialogDescription>Save as a dataset item for evaluation.</DialogDescription>
        </DialogHeader>
        <DatasetSaveForm
          draft={draft}
          picker={save?.picker}
          saving={saving.isRunning}
          onSave={datasetId ? item => void saving.run(datasetId, item) : undefined}
        />
      </DialogContent>
    </Dialog>
  );
}
