'use client';

import type { AddDatasetItemParams, CreateDatasetParams, DatasetItem } from '@mastra/client-js';
import { useState } from 'react';
import { isExpectedTrajectory } from '../utils/item-payload-guards';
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

export interface CreateDatasetFromItemsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The items copied into the new dataset. */
  items: DatasetItem[];
  /** Creates the new dataset and resolves with it. */
  onCreateDataset: (params: Pick<CreateDatasetParams, 'name' | 'description'>) => Promise<{ id: string }>;
  /** Adds one copied item to the new dataset; the dialog copies them one by one and shows its progress. */
  onAddItem: (params: AddDatasetItemParams) => Promise<unknown>;
  onSuccess?: (datasetId: string) => void;
}

export function CreateDatasetFromItemsDialog({
  open,
  onOpenChange,
  items,
  onCreateDataset,
  onAddItem,
  onSuccess,
}: CreateDatasetFromItemsDialogProps) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [progress, setProgress] = useState(0);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!name.trim()) {
      toast.error('Dataset name is required');
      return;
    }

    setIsCreating(true);
    setProgress(0);

    try {
      const dataset = await onCreateDataset({
        name: name.trim(),
        description: description.trim() || undefined,
      });

      for (const [i, item] of items.entries()) {
        await onAddItem({
          datasetId: dataset.id,
          input: item.input,
          groundTruth: item.groundTruth,
          expectedTrajectory: isExpectedTrajectory(item.expectedTrajectory) ? item.expectedTrajectory : undefined,
          toolMocks: item.toolMocks ?? undefined,
          requestContext: item.requestContext ?? undefined,
          metadata: item.metadata ?? undefined,
        });
        setProgress(i + 1);
      }

      toast.success(`Dataset created with ${items.length} items`);

      setName('');
      setDescription('');
      setIsCreating(false);
      setProgress(0);
      onOpenChange(false);

      onSuccess?.(dataset.id);
    } catch (error) {
      toast.error(`Failed to create dataset: ${error instanceof Error ? error.message : 'Unknown error'}`);
      setIsCreating(false);
      setProgress(0);
    }
  };

  const progressPercent = items.length > 0 ? (progress / items.length) * 100 : 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={isCreating}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Create Dataset from Items</DialogTitle>
        </DialogHeader>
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
                disabled={isCreating}
              />
            </Field>

            <Field>
              <FieldLabel>Description</FieldLabel>
              <Input
                value={description}
                onChange={e => setDescription(e.target.value)}
                placeholder="Enter dataset description (optional)"
                disabled={isCreating}
              />
            </Field>

            <Txt tone="muted">
              {items.length} item{items.length !== 1 ? 's' : ''} will be copied to the new dataset
            </Txt>

            {isCreating && (
              <div className="space-y-2">
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full bg-success-indicator transition-all duration-200"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
                <Txt tone="muted">
                  Copying items: {progress} / {items.length}
                </Txt>
              </div>
            )}
          </DialogBody>
          <DialogFooter>
            <DialogCancel
              onClick={() => {
                setName('');
                setDescription('');
              }}
            >
              Cancel
            </DialogCancel>
            <DialogAction type="submit" disabled={!name.trim()}>
              Create dataset
            </DialogAction>
          </DialogFooter>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
