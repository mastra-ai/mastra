'use client';

import type { AddDatasetItemParams, DatasetRecord } from '@mastra/client-js';
import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import { useDatasetItemDraft } from '../hooks/use-dataset-item-draft';
import { parseJsonField, parseToolMocksField, parseTrajectoryField } from '../utils/item-fields';
import type { ItemFieldError } from '../utils/item-fields';
import { isExpectedTrajectory, isToolMocks } from '../utils/item-payload-guards';
import { DatasetItemFields } from './dataset-item-fields-compound';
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
  /**
   * The dataset the item goes to: the host's pick, once it is one of the datasets it loaded. Saving waits for
   * it, so a pick that left the list (deleted, or created and not yet listed) is never sent.
   */
  datasetId?: string;
  /**
   * Adds the item to `datasetId`; the panel closes once it resolves. A rejection carrying schema errors shows
   * them under their field; any other is toasted.
   */
  onAdd: (datasetId: string, item: SavedItem) => Promise<void>;
  /** Rendered inside the panel, e.g. the host's create-dataset dialog, so it nests in the panel's focus scope. */
  children?: ReactNode;
};

export interface SaveAsDatasetPickerProps {
  /** The datasets to pick from, as the host loaded them. */
  datasets: DatasetRecord[];
  /** The picked dataset id; `''` when none is picked yet. */
  value: string;
  onValueChange: (datasetId: string) => void;
  /** When set, "Create dataset" is offered first and calls this instead of selecting. */
  onCreateDataset?: () => void;
}

/** Whether the form is saving: the pick holds still meanwhile. */
const SavingContext = createContext(false);

/** Holds a dataset picker still while the item it picks for saves. */
export function DatasetPickerSaving({ saving, children }: { saving: boolean; children: ReactNode }) {
  return <SavingContext.Provider value={saving}>{children}</SavingContext.Provider>;
}

/**
 * The dataset field over the datasets the host loaded. The host keeps the pick: a pick that is not listed
 * shows no selection, and the field stays open to pick again.
 */
export function DatasetPicker({ datasets, value, onValueChange, onCreateDataset }: SaveAsDatasetPickerProps) {
  const isSaving = useContext(SavingContext);
  const isListed = datasets.some(dataset => dataset.id === value);

  return (
    <Field>
      <FieldLabel required>Dataset</FieldLabel>
      <Select
        // Base UI resets an unmatched non-null value to null when items change; null means "no selection".
        value={isListed ? value : null}
        onValueChange={next => {
          if (next === CREATE_DATASET_VALUE) onCreateDataset?.();
          else if (next) onValueChange(next);
        }}
        disabled={isSaving}
      >
        <SelectTrigger>
          <SelectValue placeholder="Select a dataset" />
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
export function DatasetPickerError({
  onRetry,
  onCreateDataset,
}: {
  onRetry: () => void;
  onCreateDataset?: () => void;
}) {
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

type SaveAsValues = { input: string; groundTruth: string; trajectory: string; toolMocks: string };

type SaveAsFormProps = Pick<
  SaveAsDatasetItemDialogProps,
  'initialValues' | 'source' | 'picker' | 'onClose' | 'datasetId' | 'onAdd'
>;

/** The item's editors, seeded from the initial values each time the panel opens. */
function SaveAsForm({ initialValues, source, picker, onClose, datasetId, onAdd }: SaveAsFormProps) {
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

/** Saves data (a score, a trace…) as an item of the dataset the host picks. It never fetches. */
export function SaveAsDatasetItemDialogRoot({
  initialValues,
  breadcrumb,
  isOpen,
  onClose,
  depth = 2,
  source,
  picker,
  datasetId,
  onAdd,
  children,
}: SaveAsDatasetItemDialogProps) {
  return (
    <DataPanel
      open={isOpen}
      onClose={onClose}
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
          <DataPanel.CloseButton icon="x" onClick={onClose} label="Close save as dataset item" tooltip="Close" />
        </DataPanel.HeaderActions>
      </DataPanel.Header>

      <DataPanel.Content>
        {isOpen && (
          <SaveAsForm
            initialValues={initialValues}
            source={source}
            picker={picker}
            onClose={onClose}
            datasetId={datasetId}
            onAdd={onAdd}
          />
        )}
      </DataPanel.Content>

      {/* Rendered inside the drawer so a dialog nests in its focus scope instead of dismissing it. */}
      {children}
    </DataPanel>
  );
}
