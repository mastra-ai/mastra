'use client';

import type { DatasetItem, UpdateDatasetItemParams } from '@mastra/client-js';
import { useState } from 'react';
import { isExpectedTrajectory, isRecord, isToolMocks } from '../../utils/item-payload-guards';
import { DatasetFieldErrors } from '../dataset-field-errors';
import { Button } from '@/ds/components/Button';
import { CodeEditor } from '@/ds/components/CodeEditor';
import { Field, FieldDescription, FieldLabel } from '@/ds/components/Field';
import { Txt } from '@/ds/components/Txt';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

/** Schema validation error from API */
export interface SchemaValidationError {
  field: 'input' | 'groundTruth' | 'toolMocks';
  errors: Array<{ path: string; message: string }>;
}

/** What an edit changes on an item; the host adds which dataset and item it is. */
export type DatasetItemChanges = Omit<UpdateDatasetItemParams, 'datasetId' | 'itemId'>;

const isSchemaValidationField = (field: unknown): field is SchemaValidationError['field'] =>
  field === 'input' || field === 'groundTruth' || field === 'toolMocks';

/** Reads the schema validation details the API puts at the end of its error message. */
function parseValidationError(error: unknown): SchemaValidationError | undefined {
  if (!(error instanceof Error)) return undefined;

  // API error format: "HTTP error! status: 400 - {\"error\":\"...\",\"field\":\"...\",\"errors\":[...]}"
  const match = error.message.match(/- ({.*})$/);
  if (!match?.[1]) return undefined;

  try {
    const parsed: unknown = JSON.parse(match[1]);
    if (typeof parsed !== 'object' || parsed === null || !('field' in parsed) || !('errors' in parsed))
      return undefined;
    if (!isSchemaValidationField(parsed.field) || !Array.isArray(parsed.errors)) return undefined;
    return { field: parsed.field, errors: parsed.errors };
  } catch {
    return undefined;
  }
}

interface ItemDraft {
  input: string;
  groundTruth: string;
  metadata: string;
  trajectory: string;
  toolMocks: string;
  requestContext: string;
}

const toText = (value: unknown) => (value ? JSON.stringify(value, null, 2) : '');

const draftOf = (item: DatasetItem): ItemDraft => ({
  input: JSON.stringify(item.input, null, 2),
  groundTruth: toText(item.groundTruth),
  metadata: toText(item.metadata),
  trajectory: toText(item.expectedTrajectory),
  toolMocks: item.toolMocks?.length ? JSON.stringify(item.toolMocks, null, 2) : '',
  requestContext: toText(item.requestContext),
});

type ParsedDraft = { changes: DatasetItemChanges } | { error: string };

/** Parses the draft into the changes to save, or says which field is not valid JSON. */
function parseDraft(draft: ItemDraft): ParsedDraft {
  const parse = (text: string): { value: unknown } | undefined => {
    try {
      return { value: JSON.parse(text) };
    } catch {
      return undefined;
    }
  };

  const input = parse(draft.input);
  if (!input) return { error: 'Input must be valid JSON' };
  const groundTruth = draft.groundTruth.trim() ? parse(draft.groundTruth) : { value: undefined };
  if (!groundTruth) return { error: 'Ground Truth must be valid JSON' };
  const metadata = draft.metadata.trim() ? parse(draft.metadata) : { value: undefined };
  if (!metadata || (metadata.value !== undefined && !isRecord(metadata.value))) {
    return { error: 'Metadata must be valid JSON' };
  }
  // An empty trajectory clears it (null); leaving the key out would keep the existing one.
  const trajectory = draft.trajectory.trim() ? parse(draft.trajectory) : { value: null };
  if (!trajectory || !isExpectedTrajectory(trajectory.value))
    return { error: 'Expected Trajectory must be valid JSON' };
  // Empty tool mocks clear them.
  const toolMocks = draft.toolMocks.trim() ? parse(draft.toolMocks) : { value: [] };
  if (!toolMocks) return { error: 'Tool Mocks must be valid JSON' };
  if (!isToolMocks(toolMocks.value)) return { error: 'Tool Mocks must be a JSON array' };
  const requestContext = draft.requestContext.trim() ? parse(draft.requestContext) : { value: undefined };
  if (!requestContext || (requestContext.value !== undefined && !isRecord(requestContext.value))) {
    return { error: 'Request Context must be valid JSON' };
  }

  return {
    changes: {
      input: input.value,
      groundTruth: groundTruth.value,
      metadata: isRecord(metadata.value) ? metadata.value : undefined,
      expectedTrajectory: trajectory.value ?? null,
      toolMocks: toolMocks.value,
      requestContext: isRecord(requestContext.value) ? requestContext.value : undefined,
    },
  };
}

export interface DatasetItemEditFormProps {
  item: DatasetItem;
  /** Saves the changes. The form shows its progress, and the schema errors of a rejection on their fields. */
  onSave: (changes: DatasetItemChanges) => Promise<void>;
  /** Leaves the form, after a save or a cancel. */
  onDone: () => void;
}

/** Edits a dataset item\'s payloads as JSON. */
export function DatasetItemEditForm({ item, onSave, onDone }: DatasetItemEditFormProps) {
  const [draft, setDraft] = useState(() => draftOf(item));
  const [validationErrors, setValidationErrors] = useState<SchemaValidationError>();
  const saving = usePendingAction(onSave, {
    onError: error => {
      const schemaError = parseValidationError(error);
      if (schemaError) setValidationErrors(schemaError);
      else toast.error(`Failed to update item: ${error instanceof Error ? error.message : 'Unknown error'}`);
    },
  });

  const edit = (field: keyof ItemDraft) => (value: string) => {
    setDraft(current => ({ ...current, [field]: value }));
    if (validationErrors?.field === field) setValidationErrors(undefined);
  };

  const save = async () => {
    const parsed = parseDraft(draft);
    if ('error' in parsed) {
      toast.error(parsed.error);
      return;
    }
    if (await saving.run(parsed.changes)) {
      toast.success('Item updated successfully');
      onDone();
    }
  };

  const isSaving = saving.isRunning;

  return (
    <>
      <div className="mb-4">
        <Txt as="h3" variant="heading" className="flex items-center gap-2">
          <IconPencil className="size-icon-lg" /> Edit Item
        </Txt>
      </div>

      <div className="space-y-6">
        <Field invalid={validationErrors?.field === 'input'}>
          <FieldLabel required>Input (JSON)</FieldLabel>
          <CodeEditor value={draft.input} onChange={edit('input')} showCopyButton={false} className="min-h-[120px]" />
          {validationErrors?.field === 'input' && <DatasetFieldErrors field="input" errors={validationErrors.errors} />}
        </Field>

        <Field invalid={validationErrors?.field === 'groundTruth'}>
          <FieldLabel>Ground Truth (JSON, optional)</FieldLabel>
          <CodeEditor
            value={draft.groundTruth}
            onChange={edit('groundTruth')}
            showCopyButton={false}
            className="min-h-[100px]"
          />
          {validationErrors?.field === 'groundTruth' && (
            <DatasetFieldErrors field="groundTruth" errors={validationErrors.errors} />
          )}
        </Field>

        <Field>
          <FieldLabel>Expected Trajectory (JSON, optional)</FieldLabel>
          <CodeEditor
            value={draft.trajectory}
            onChange={edit('trajectory')}
            showCopyButton={false}
            className="min-h-[80px]"
          />
        </Field>

        <Field invalid={validationErrors?.field === 'toolMocks'}>
          <FieldLabel>Tool Mocks (JSON array, optional)</FieldLabel>
          <FieldDescription>
            Ordered static mocks served in place of executing the tool. Each entry is{' '}
            <code>{`{ "toolName", "args", "output" }`}</code>. Calling a mocked tool with non-matching args fails the
            item; unmocked tools run live.
          </FieldDescription>
          <CodeEditor
            value={draft.toolMocks}
            onChange={edit('toolMocks')}
            showCopyButton={false}
            className="min-h-[100px]"
          />
          {validationErrors?.field === 'toolMocks' && (
            <DatasetFieldErrors field="toolMocks" errors={validationErrors.errors} />
          )}
        </Field>

        <Field>
          <FieldLabel>Request Context (JSON, optional)</FieldLabel>
          <CodeEditor
            value={draft.requestContext}
            onChange={edit('requestContext')}
            showCopyButton={false}
            className="min-h-[80px]"
          />
        </Field>

        <Field>
          <FieldLabel>Metadata (JSON, optional)</FieldLabel>
          <CodeEditor
            value={draft.metadata}
            onChange={edit('metadata')}
            showCopyButton={false}
            className="min-h-[80px]"
          />
        </Field>

        <div className="flex gap-2 pt-4">
          <Button icon={<IconCheckmark2Medium />} variant="primary" onClick={() => void save()} loading={isSaving}>
            Save changes
          </Button>
          <Button icon={<IconCrossMedium />} onClick={onDone} disabled={isSaving}>
            Cancel
          </Button>
        </div>
      </div>
    </>
  );
}
