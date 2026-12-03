import type { AddDatasetItemParams, DatasetRecord } from '@mastra/client-js';
import { useState } from 'react';
import { useDatasetSaveDialogContext } from './dataset-save-dialog-context';
import { CodeEditor } from '@/ds/components/CodeEditor';
import { DialogAction, DialogBody, DialogCancel, DialogFooter } from '@/ds/components/Dialog';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ds/components/Select';
import { toast } from '@/utils/toast';

/** The item `DatasetSaveDialog.Form` asks the host to save, with its JSON parsed. */
export type DatasetSaveItem = Pick<AddDatasetItemParams, 'datasetId' | 'input' | 'groundTruth'>;

export interface DatasetSaveDialogFormProps {
  /** Datasets the item can go to; render `DatasetSaveDialog.Empty` instead when there are none. */
  datasets: DatasetRecord[];
  /** JSON the Input editor starts with. */
  initialInput: string;
  /** JSON the Ground Truth editor starts with; left empty, the item has no ground truth. */
  initialGroundTruth?: string;
  /** Saves the item. The dialog closes once it resolves, and shows the error when it rejects. */
  onSave: (item: DatasetSaveItem) => Promise<unknown>;
}

type ParsedJson = { ok: true; value: unknown } | { ok: false };

function parseJson(text: string): ParsedJson {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** Picks a dataset and edits the item's input and ground truth as JSON. */
export function DatasetSaveDialogForm({
  datasets,
  initialInput,
  initialGroundTruth = '',
  onSave,
}: DatasetSaveDialogFormProps) {
  const { close, pending } = useDatasetSaveDialogContext();
  const [datasetId, setDatasetId] = useState('');
  const [input, setInput] = useState(initialInput);
  const [groundTruth, setGroundTruth] = useState(initialGroundTruth);

  const handleSave = async () => {
    if (!datasetId) {
      toast.error('Please select a dataset');
      return;
    }

    const parsedInput = parseJson(input);
    if (!parsedInput.ok) {
      toast.error('Input must be valid JSON');
      return;
    }

    const parsedGroundTruth = groundTruth.trim() ? parseJson(groundTruth) : undefined;
    if (parsedGroundTruth && !parsedGroundTruth.ok) {
      toast.error('Ground Truth must be valid JSON');
      return;
    }

    try {
      await onSave({ datasetId, input: parsedInput.value, groundTruth: parsedGroundTruth?.value });
      const dataset = datasets.find(d => d.id === datasetId);
      toast.success(`Item saved to "${dataset?.name}"`);
      close();
    } catch (error) {
      toast.error(`Failed to save item: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  };

  return (
    <>
      <DialogBody>
        <Field>
          <FieldLabel>Dataset</FieldLabel>
          <Select value={datasetId || null} onValueChange={setDatasetId} disabled={pending}>
            <SelectTrigger>
              <SelectValue placeholder="Select a dataset" />
            </SelectTrigger>
            <SelectContent>
              {datasets.map(dataset => (
                <SelectItem key={dataset.id} value={dataset.id}>
                  {dataset.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>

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
        <DialogAction onConfirm={() => void handleSave()} disabled={!datasetId}>
          Save item
        </DialogAction>
      </DialogFooter>
    </>
  );
}
