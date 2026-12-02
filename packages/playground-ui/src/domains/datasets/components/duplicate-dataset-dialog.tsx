'use client';
import type { AddDatasetItemParams, CreateDatasetParams, DatasetRecord, MastraClient } from '@mastra/client-js';
import { useState } from 'react';
import { isRecord } from '../utils/item-payload-guards';
import {
  Dialog,
  DialogAction,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ds/components/Dialog';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Form } from '@/ds/components/Form';
import { Input } from '@/ds/components/Input';
import { Txt } from '@/ds/components/Txt';
import { toast } from '@/utils/toast';

const PER_PAGE = 100;

export interface DuplicateDatasetDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dataset being duplicated: its name and description prefill the copy. */
  source: Pick<DatasetRecord, 'name' | 'description'>;
  /** Lists one page of the source dataset's items (`perPage` items from `page`, 0-based). */
  onListItems: (page: number, perPage: number) => ReturnType<MastraClient['listDatasetItems']>;
  /** Creates the copy (scoped to the source's target) and resolves with it. */
  onCreateDataset: (params: Pick<CreateDatasetParams, 'name' | 'description'>) => Promise<{ id: string }>;
  /** Adds one copied item; the dialog copies them one by one and shows its progress. */
  onAddItem: (params: AddDatasetItemParams) => Promise<unknown>;
  onSuccess?: (datasetId: string) => void;
}

type Progress = { phase: 'idle' | 'fetching' | 'creating' | 'copying'; current: number; total: number };

const IDLE: Progress = { phase: 'idle', current: 0, total: 0 };

function progressText({ phase, current, total }: Progress) {
  if (phase === 'fetching') return `Fetching items: ${current}${total > 0 ? ` / ${total}` : ''}`;
  if (phase === 'creating') return 'Creating dataset...';
  if (phase === 'copying') return `Copying items: ${current} / ${total}`;
  return '';
}

type CopiedItem = Pick<AddDatasetItemParams, 'input' | 'groundTruth' | 'metadata'>;

/** Copies a dataset and its items into a new dataset. */
export function DuplicateDatasetDialog({ open, onOpenChange, ...form }: DuplicateDatasetDialogProps) {
  const [progress, setProgress] = useState<Progress>(IDLE);

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={progress.phase !== 'idle'}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Duplicate Dataset</DialogTitle>
        </DialogHeader>
        {/* Mounted only while open, so every opening starts from the source's name and description. */}
        <DuplicateDatasetForm
          {...form}
          progress={progress}
          onProgress={setProgress}
          onDone={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

type DuplicateDatasetFormProps = Omit<DuplicateDatasetDialogProps, 'open' | 'onOpenChange'> & {
  progress: Progress;
  onProgress: (progress: Progress) => void;
  onDone: () => void;
};

function DuplicateDatasetForm({
  source,
  onListItems,
  onCreateDataset,
  onAddItem,
  onSuccess,
  progress,
  onProgress,
  onDone,
}: DuplicateDatasetFormProps) {
  const [name, setName] = useState(`${source.name} (Copy)`);
  const [description, setDescription] = useState(source.description ?? '');
  const isDuplicating = progress.phase !== 'idle';

  const listAllItems = async () => {
    const items: CopiedItem[] = [];
    for (let page = 0; ; page++) {
      const response = await onListItems(page, PER_PAGE);
      const pageItems = response.items ?? [];
      items.push(
        ...pageItems.map(item => ({
          input: item.input,
          groundTruth: item.groundTruth,
          metadata: isRecord(item.metadata) ? item.metadata : undefined,
        })),
      );
      const total = response.pagination?.total ?? items.length;
      onProgress({ phase: 'fetching', current: items.length, total });
      if (pageItems.length === 0 || (page + 1) * PER_PAGE >= total) return items;
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!name.trim()) {
      toast.error('Dataset name is required');
      return;
    }

    onProgress({ phase: 'fetching', current: 0, total: 0 });
    try {
      const items = await listAllItems();

      onProgress({ phase: 'creating', current: 0, total: items.length });
      const dataset = await onCreateDataset({ name: name.trim(), description: description.trim() || undefined });

      onProgress({ phase: 'copying', current: 0, total: items.length });
      for (const [index, item] of items.entries()) {
        await onAddItem({ datasetId: dataset.id, ...item });
        onProgress({ phase: 'copying', current: index + 1, total: items.length });
      }

      toast.success(`Dataset duplicated with ${items.length} items`);
      onProgress(IDLE);
      onDone();
      onSuccess?.(dataset.id);
    } catch (error) {
      toast.error(`Failed to duplicate dataset: ${error instanceof Error ? error.message : 'Unknown error'}`);
      onProgress(IDLE);
    }
  };

  const progressPercent = progress.total > 0 ? (progress.current / progress.total) * 100 : 0;

  return (
    <Form onSubmit={handleSubmit}>
      <DialogBody>
        <Field>
          <FieldLabel required>Name</FieldLabel>
          <Input
            required
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder="Enter dataset name"
            autoFocus
            disabled={isDuplicating}
          />
        </Field>

        <Field>
          <FieldLabel>Description</FieldLabel>
          <Input
            value={description}
            onChange={e => setDescription(e.target.value)}
            placeholder="Enter dataset description (optional)"
            disabled={isDuplicating}
          />
        </Field>

        <Txt tone="muted">All items from &quot;{source.name}&quot; will be copied to the new dataset</Txt>

        {isDuplicating && (
          <div className="space-y-2">
            <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full bg-success-indicator transition-all duration-200"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
            <Txt tone="muted">{progressText(progress)}</Txt>
          </div>
        )}
      </DialogBody>
      <DialogFooter>
        <DialogCancel>Cancel</DialogCancel>
        <DialogAction type="submit" disabled={!name.trim()}>
          Duplicate dataset
        </DialogAction>
      </DialogFooter>
    </Form>
  );
}
