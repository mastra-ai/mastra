import { Controller, useForm } from 'react-hook-form';
import type { DatasetSchemaDialogProps, DatasetSchemaFormValues, SchemaKey } from './dataset-schema-dialog';
import { SchemaEditorPane } from './schema-editor-pane';
import { DialogAction, DialogBody, DialogCancel, DialogFooter } from '@/ds/components/Dialog';
import { Notice } from '@/ds/components/Notice';
import { Tab, TabContent, TabList, Tabs } from '@/ds/components/Tabs';
import { toast } from '@/utils/toast';

export interface DatasetSchemaFormProps {
  dataset: DatasetSchemaDialogProps['dataset'];
  onSave: DatasetSchemaDialogProps['onSave'];
  onSaved: () => void;
}

export function DatasetSchemaForm({ dataset, onSave, onSaved }: DatasetSchemaFormProps) {
  const {
    control,
    handleSubmit,
    setError,
    clearErrors,
    formState: { errors },
  } = useForm<DatasetSchemaFormValues>({
    defaultValues: {
      inputSchema: dataset.inputSchema ?? null,
      groundTruthSchema: dataset.groundTruthSchema ?? null,
      requestContextSchema: dataset.requestContextSchema ?? null,
    },
  });
  const hasInvalidSchema = SCHEMA_TABS.some(({ key }) => errors[key]);

  const setValidity = (key: SchemaKey, valid: boolean) => {
    if (valid) clearErrors(key);
    else setError(key, { type: 'invalid' });
  };

  const submit = handleSubmit(async schemas => {
    try {
      await onSave(schemas);
      toast.success('Dataset schema saved');
      onSaved();
    } catch (error) {
      const failingCount = getFailingItemsCount(error);
      if (failingCount > 0) {
        setError('root.server', {
          message: `${failingCount} existing item(s) fail validation. Fix items or adjust schema.`,
        });
      } else {
        toast.error(`Failed to save schema: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }
  });

  return (
    <>
      <DialogBody layout="fill">
        <Tabs defaultTab={SCHEMA_TABS[0].key} className="flex min-h-0 flex-1 flex-col">
          <TabList>
            {SCHEMA_TABS.map(({ key, label }) => (
              <Tab key={key} value={key}>
                {label}
              </Tab>
            ))}
          </TabList>
          {SCHEMA_TABS.map(({ key, label }) => (
            <TabContent key={key} value={key} keepMounted className="min-h-0 flex-1">
              <Controller
                control={control}
                name={key}
                render={({ field }) => (
                  <SchemaEditorPane
                    label={label}
                    value={field.value}
                    onChange={schema => {
                      field.onChange(schema);
                      clearErrors('root.server');
                    }}
                    onValidityChange={valid => setValidity(key, valid)}
                  />
                )}
              />
            </TabContent>
          ))}
        </Tabs>

        {errors.root?.server ? (
          <div role="alert">
            <Notice variant="destructive">{errors.root.server.message}</Notice>
          </div>
        ) : null}
      </DialogBody>
      <DialogFooter>
        <DialogCancel>Cancel</DialogCancel>
        <DialogAction onConfirm={submit} disabled={hasInvalidSchema}>
          Save schema
        </DialogAction>
      </DialogFooter>
    </>
  );
}

export const SCHEMA_TABS = [
  { key: 'inputSchema', label: 'Input' },
  { key: 'groundTruthSchema', label: 'Ground truth' },
  { key: 'requestContextSchema', label: 'Request context' },
] as const satisfies ReadonlyArray<{ key: SchemaKey; label: string }>;

function getFailingItemsCount(error: unknown): number {
  const failingItems = (error as { body?: { cause?: { failingItems?: unknown } } })?.body?.cause?.failingItems;
  return Array.isArray(failingItems) ? failingItems.length : 0;
}
