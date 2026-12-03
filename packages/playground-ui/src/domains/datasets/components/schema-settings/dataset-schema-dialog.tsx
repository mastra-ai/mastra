import type { DatasetRecord } from '@mastra/client-js';
import { useState } from 'react';
import { DatasetSchemaForm } from './dataset-schema-form';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/ds/components/Dialog';

export interface DatasetSchemaDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The schemas the form starts from. */
  dataset: Pick<DatasetRecord, 'inputSchema' | 'groundTruthSchema' | 'requestContextSchema'>;
  /** Saves the schemas. The dialog stays pending until it settles; a rejection listing failing items is shown inline. */
  onSave: (schemas: DatasetSchemaFormValues) => Promise<void>;
}

export type SchemaKey = 'inputSchema' | 'groundTruthSchema' | 'requestContextSchema';
type SchemaValue = Record<string, unknown> | null;
export type DatasetSchemaFormValues = Record<SchemaKey, SchemaValue>;

export function DatasetSchemaDialog({ open, onOpenChange, dataset, onSave }: DatasetSchemaDialogProps) {
  const [isSaving, setIsSaving] = useState(false);
  const save = async (schemas: DatasetSchemaFormValues) => {
    setIsSaving(true);
    try {
      await onSave(schemas);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={isSaving}>
      <DialogContent size="full">
        <DialogHeader>
          <DialogTitle>Dataset schema</DialogTitle>
          <DialogDescription>
            JSON Schemas validate the items of this dataset. Leave a schema empty to skip validation.
          </DialogDescription>
        </DialogHeader>
        {/* Mounted only while open, so every opening starts from the dataset's current schemas. */}
        <DatasetSchemaForm dataset={dataset} onSave={save} onSaved={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}
