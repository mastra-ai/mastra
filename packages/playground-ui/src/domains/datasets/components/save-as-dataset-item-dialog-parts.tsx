'use client';

import type { AddDatasetItemParams, DatasetRecord } from '@mastra/client-js';
import { createContext, useContext, useState } from 'react';
import type { ReactNode } from 'react';
import { isExpectedTrajectory, isToolMocks } from '../utils/item-payload-guards';
import { DatasetPickerLoadError } from './dataset-picker-load-error';
import { Button } from '@/ds/components/Button';
import { CodeEditor } from '@/ds/components/CodeEditor';
import { DataPanel } from '@/ds/components/DataPanel';
import type { DataPanelProps } from '@/ds/components/DataPanel';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Form } from '@/ds/components/Form';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/ds/components/Select';
import { Txt } from '@/ds/components/Txt';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

const CREATE_DATASET_VALUE = '__create-dataset__';

export type CreateDatasetDialogRenderProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: (datasetId: string) => void;
};

/** What the editors start from: JSON as text. */
export interface SaveAsDatasetItemInitialValues {
  input: string;
  groundTruth: string;
  /** JSON of the expected trajectory. */
  trajectory?: string;
  /** JSON of the tool mocks (array of `{ toolName, args, output }`). */
  toolMocks?: string;
}

type SavedItem = Omit<AddDatasetItemParams, 'datasetId'>;

export type SaveAsDatasetItemDialogProps = {
  initialValues: SaveAsDatasetItemInitialValues;
  breadcrumb: ReactNode;
  isOpen: boolean;
  onClose: () => void;
  /** Sibling-drawer elevation (see `DataPanel`); render after the panel it covers. */
  depth?: DataPanelProps['depth'];
  source?: AddDatasetItemParams['source'];
  /** The dataset field: `SaveAsDatasetItemDialog.DatasetPicker` with the host's datasets, or its skeleton. */
  picker: ReactNode;
  /** Adds the item to the picked dataset; the panel closes once it resolves and toasts a rejection. */
  onAdd: (datasetId: string, item: SavedItem) => Promise<void>;
  /**
   * Renders a create-dataset dialog. When set, the Dataset select offers "Create dataset" as its
   * first option and selects the new dataset once created.
   */
  renderCreateDatasetDialog?: (props: CreateDatasetDialogRenderProps) => ReactNode;
};

type PickContextValue = {
  pickedDatasetId: string;
  pick: (datasetId: string) => void;
  onCreateDataset?: () => void;
  /** The save in progress: the pick holds still meanwhile. */
  saving: { isRunning: boolean };
};

const PickContext = createContext<PickContextValue | undefined>(undefined);

function usePick() {
  const context = useContext(PickContext);
  if (!context) throw new Error('SaveAsDatasetItemDialog parts must be rendered inside <SaveAsDatasetItemDialog>.');
  return context;
}

/** The dataset field over the datasets the host loaded. */
export function DatasetPicker({ datasets }: { datasets: DatasetRecord[] }) {
  const { pickedDatasetId, pick, onCreateDataset, saving } = usePick();
  // A just-created dataset is picked before the host's refetch lists it: the field waits for it meanwhile.
  const isListed = datasets.some(dataset => dataset.id === pickedDatasetId);
  const isWaitingForPick = Boolean(pickedDatasetId) && !isListed;

  return (
    <Field>
      <FieldLabel required>Dataset</FieldLabel>
      <Select
        // Base UI resets an unmatched non-null value to null when items change; null means "no selection".
        value={isListed ? pickedDatasetId : null}
        onValueChange={value => {
          if (value === CREATE_DATASET_VALUE) onCreateDataset?.();
          else if (value) pick(value);
        }}
        disabled={saving.isRunning || isWaitingForPick}
      >
        <SelectTrigger>
          <SelectValue placeholder={isWaitingForPick ? 'Loading datasets...' : 'Select a dataset'} />
        </SelectTrigger>
        <SelectContent>
          {onCreateDataset && <SelectItem value={CREATE_DATASET_VALUE}>Create dataset</SelectItem>}
          {datasets.length === 0
            ? !onCreateDataset && (
                <Txt as="p" variant="body" tone="muted" className="px-2 py-4 text-center">
                  No datasets available
                </Txt>
              )
            : datasets.map(dataset => (
                <SelectItem key={dataset.id} value={dataset.id}>
                  {dataset.name}
                </SelectItem>
              ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

/** The dataset field when the host failed to load the datasets: retry, and "Create dataset" when offered. */
export function DatasetPickerError({ onRetry }: { onRetry: () => void }) {
  const { onCreateDataset } = usePick();
  return <DatasetPickerLoadError onRetry={onRetry} onCreateDataset={onCreateDataset} />;
}

/** The dataset field while the host loads the datasets. */
export function DatasetPickerSkeleton() {
  return (
    <Field>
      <FieldLabel required>Dataset</FieldLabel>
      <Select value={null} disabled>
        <SelectTrigger>
          <SelectValue placeholder="Loading datasets..." />
        </SelectTrigger>
      </Select>
    </Field>
  );
}

type ParsedItem = { item: SavedItem } | { error: string };

function parseItem(values: SaveAsDatasetItemInitialValues): ParsedItem {
  const parse = (text: string): { value: unknown } | undefined => {
    try {
      return { value: JSON.parse(text) };
    } catch {
      return undefined;
    }
  };

  const input = parse(values.input);
  if (!input) return { error: 'Input must be valid JSON' };
  const groundTruth = values.groundTruth.trim() ? parse(values.groundTruth) : { value: undefined };
  if (!groundTruth) return { error: 'Ground Truth must be valid JSON' };
  const trajectory = values.trajectory?.trim() ? parse(values.trajectory) : { value: undefined };
  if (!trajectory || !isExpectedTrajectory(trajectory.value))
    return { error: 'Expected Trajectory must be valid JSON' };
  const toolMocks = values.toolMocks?.trim() ? parse(values.toolMocks) : { value: undefined };
  if (!toolMocks) return { error: 'Tool Mocks must be valid JSON' };
  if (toolMocks.value !== undefined && !isToolMocks(toolMocks.value))
    return { error: 'Tool Mocks must be a JSON array' };

  return {
    item: {
      input: input.value,
      groundTruth: groundTruth.value,
      expectedTrajectory: trajectory.value ?? undefined,
      toolMocks: toolMocks.value,
    },
  };
}

type SaveAsFormProps = Pick<SaveAsDatasetItemDialogProps, 'initialValues' | 'source' | 'picker' | 'onClose'> & {
  /** Saves the item to the picked dataset, tracked: `run` resolves `true` once saved. */
  saving: { run: (item: SavedItem) => Promise<boolean>; isRunning: boolean };
  canSave: boolean;
};

/** The item's editors, seeded from the initial values each time the panel opens. */
function SaveAsForm({ initialValues, source, picker, onClose, saving, canSave }: SaveAsFormProps) {
  const [values, setValues] = useState({
    input: initialValues.input,
    groundTruth: initialValues.groundTruth,
    trajectory: initialValues.trajectory ?? '',
    toolMocks: initialValues.toolMocks ?? '',
  });
  const edit = (field: keyof typeof values) => (value: string) =>
    setValues(current => ({ ...current, [field]: value }));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseItem(values);
    if ('error' in parsed) {
      toast.error(parsed.error);
      return;
    }
    // The source is passed through as is; it is not editable here.
    if (await saving.run({ ...parsed.item, ...(source ? { source } : {}) })) onClose();
  };

  return (
    <Form onSubmit={handleSubmit}>
      {picker}

      <Field>
        <FieldLabel required>Input (JSON)</FieldLabel>
        <CodeEditor value={values.input} onChange={edit('input')} showCopyButton={false} className="min-h-30" />
      </Field>

      <Field>
        <FieldLabel>Ground Truth (JSON, optional)</FieldLabel>
        <CodeEditor
          value={values.groundTruth}
          onChange={edit('groundTruth')}
          showCopyButton={false}
          className="min-h-20"
        />
      </Field>

      <Field>
        <FieldLabel>Expected Trajectory (JSON, optional)</FieldLabel>
        <CodeEditor
          value={values.trajectory}
          onChange={edit('trajectory')}
          showCopyButton={false}
          className="min-h-20"
        />
      </Field>

      <Field>
        <FieldLabel>Tool Mocks (JSON, optional)</FieldLabel>
        <CodeEditor value={values.toolMocks} onChange={edit('toolMocks')} showCopyButton={false} className="min-h-20" />
      </Field>

      <div className="flex justify-end gap-2 pt-4">
        <Button icon={<IconCrossMedium />} type="button" onClick={onClose}>
          Cancel
        </Button>
        <Button
          icon={<IconCheckmark2Medium />}
          type="submit"
          variant="default"
          disabled={!canSave}
          loading={saving.isRunning}
        >
          Save item
        </Button>
      </div>
    </Form>
  );
}

/** Saves data (a score, a trace…) as an item of a dataset the user picks. It never fetches. */
export function SaveAsDatasetItemDialogRoot({
  initialValues,
  breadcrumb,
  isOpen,
  onClose,
  depth = 2,
  source,
  picker,
  onAdd,
  renderCreateDatasetDialog,
}: SaveAsDatasetItemDialogProps) {
  const [pickedDatasetId, setPickedDatasetId] = useState('');
  const [isCreateDatasetOpen, setIsCreateDatasetOpen] = useState(false);
  const adding = usePendingAction(onAdd, {
    onError: error => toast.error(`Failed to save item: ${error instanceof Error ? error.message : 'Unknown error'}`),
  });

  const close = () => {
    setPickedDatasetId('');
    onClose();
  };

  return (
    <PickContext.Provider
      value={{
        pickedDatasetId,
        pick: setPickedDatasetId,
        onCreateDataset: renderCreateDatasetDialog ? () => setIsCreateDatasetOpen(true) : undefined,
        saving: adding,
      }}
    >
      <DataPanel
        open={isOpen}
        onClose={close}
        title="Save as Dataset Item"
        description="Save data as a dataset item"
        depth={depth}
      >
        <DataPanel.Header>
          <DataPanel.Heading>
            Save as Dataset Item
            <b className="whitespace-nowrap">{breadcrumb}</b>
          </DataPanel.Heading>
          <DataPanel.HeaderActions>
            <DataPanel.CloseButton icon="x" onClick={close} label="Close save as dataset item" tooltip="Close" />
          </DataPanel.HeaderActions>
        </DataPanel.Header>

        <DataPanel.Content>
          {isOpen && (
            <SaveAsForm
              initialValues={initialValues}
              source={source}
              picker={picker}
              onClose={close}
              saving={{ run: item => adding.run(pickedDatasetId, item), isRunning: adding.isRunning }}
              canSave={Boolean(pickedDatasetId)}
            />
          )}
        </DataPanel.Content>

        {/* Rendered inside the drawer so the dialog nests in its focus scope instead of dismissing it. */}
        {renderCreateDatasetDialog?.({
          open: isCreateDatasetOpen,
          onOpenChange: setIsCreateDatasetOpen,
          onSuccess: setPickedDatasetId,
        })}
      </DataPanel>
    </PickContext.Provider>
  );
}
