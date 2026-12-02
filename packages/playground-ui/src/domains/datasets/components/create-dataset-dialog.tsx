'use client';

import { useForm } from 'react-hook-form';
import { createNameSuffix } from '../utils/default-names';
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
import { Form } from '@/ds/components/Form';
import { Input } from '@/ds/components/Input';
import { usePendingAction } from '@/hooks/use-pending-action';
import { useLinkComponent } from '@/lib/framework';
import { toast } from '@/utils/toast';

export interface CreateDatasetDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Creates the dataset named `name` (scoped to whatever target the host picked) and resolves with it.
   * The dialog shows its progress; a rejection keeps it open and says why.
   */
  onCreate: (name: string) => Promise<{ id: string }>;
  /** Called with the new dataset id. When omitted, the dialog navigates to the new dataset. */
  onSuccess?: (datasetId: string) => void;
}

interface CreateDatasetFormValues {
  name: string;
}

export function CreateDatasetDialog({ open, onOpenChange, onCreate, onSuccess }: CreateDatasetDialogProps) {
  const { navigate, paths } = useLinkComponent();

  const creation = usePendingAction(
    async (name: string) => {
      const created = await onCreate(name);
      toast.success('Dataset created successfully');
      onOpenChange(false);
      if (onSuccess) onSuccess(created.id);
      else navigate(paths.datasetLink(created.id));
    },
    {
      onError: error =>
        toast.error(`Failed to create dataset: ${error instanceof Error ? error.message : 'Unknown error'}`),
    },
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={creation.isRunning}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>Create new dataset</DialogTitle>
          <DialogDescription>Datasets group test cases used to evaluate your agents and workflows.</DialogDescription>
        </DialogHeader>
        {/* Mounted only while open, so every opening starts from a fresh form and a new default name. */}
        <CreateDatasetDialogForm onSubmit={creation.run} />
      </DialogContent>
    </Dialog>
  );
}

function CreateDatasetDialogForm({ onSubmit }: { onSubmit: (name: string) => Promise<unknown> }) {
  const { register, handleSubmit, watch } = useForm<CreateDatasetFormValues>({
    defaultValues: { name: `Dataset ${createNameSuffix()}` },
  });
  const name = watch('name');

  const submit = handleSubmit(async values => {
    if (!values.name.trim()) {
      toast.error('Dataset name is required');
      return;
    }
    await onSubmit(values.name.trim());
  });

  return (
    <Form onSubmit={submit} className="min-h-0 flex-1">
      <DialogBody>
        <Field>
          <FieldLabel required>Name</FieldLabel>
          <Input required {...register('name')} placeholder="Enter dataset name" autoFocus />
        </Field>
      </DialogBody>
      <DialogFooter>
        <DialogCancel>Cancel</DialogCancel>
        <DialogAction type="submit" disabled={!name.trim()}>
          Create dataset
        </DialogAction>
      </DialogFooter>
    </Form>
  );
}
