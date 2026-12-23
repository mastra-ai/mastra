'use client';

import { useReducer } from 'react';
import { EditDatasetFormContext } from './edit-dataset-form-context';
import type {
  EditDatasetFormProps,
  EditedDataset,
  EditDatasetFormState,
  EditDatasetFormAction,
} from './edit-dataset-form-context';
import { Button } from '@/ds/components/Button';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Form } from '@/ds/components/Form';
import { Input } from '@/ds/components/Input';
import { Notice } from '@/ds/components/Notice';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { toast } from '@/utils/toast';

/** Edits a dataset's name, description, default scorers and schemas. */
export function EditDatasetFormRoot({ dataset, onSave, onDone, children }: EditDatasetFormProps) {
  const [state, dispatch] = useReducer(editDatasetFormReducer, dataset, getInitialFormState);
  const hasSchemas = Boolean(dataset.inputSchema || dataset.groundTruthSchema || dataset.requestContextSchema);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    if (!state.name.trim()) {
      toast.error('Dataset name is required');
      return;
    }

    dispatch({ type: 'saveStarted' });
    try {
      await onSave({
        name: state.name.trim(),
        description: state.description.trim() || undefined,
        inputSchema: state.schemas.inputSchema,
        groundTruthSchema: state.schemas.outputSchema,
        requestContextSchema: state.schemas.requestContextSchema,
        scorerIds: state.scorerIds.length > 0 ? state.scorerIds : null,
      });
    } catch (error) {
      // Existing items may fail the new schemas.
      const count = failingItemsCount(error);
      if (count > 0) {
        dispatch({
          type: 'saveFailed',
          validationError: `${count} existing item(s) fail validation. Fix items or adjust schema.`,
        });
        return;
      }
      dispatch({ type: 'saveFailed' });
      toast.error(`Failed to update dataset: ${error instanceof Error ? error.message : 'Unknown error'}`);
      return;
    }
    toast.success('Dataset updated successfully');
    onDone();
  };

  return (
    <EditDatasetFormContext.Provider value={{ state, dispatch, hasSchemas }}>
      <Form onSubmit={handleSubmit}>
        <Field>
          <FieldLabel required>Name</FieldLabel>
          <Input
            required
            value={state.name}
            onChange={e => dispatch({ type: 'setStringField', field: 'name', value: e.target.value })}
            placeholder="Enter dataset name"
            autoFocus
          />
        </Field>

        <Field>
          <FieldLabel>Description</FieldLabel>
          <Input
            value={state.description}
            onChange={e => dispatch({ type: 'setStringField', field: 'description', value: e.target.value })}
            placeholder="Enter dataset description (optional)"
          />
        </Field>

        {children}

        {state.validationError ? (
          <div role="alert">
            <Notice variant="destructive">{state.validationError}</Notice>
          </div>
        ) : null}

        <div className="flex justify-end gap-2 pt-4">
          <Button icon={<IconCrossMedium />} type="button" onClick={onDone}>
            Cancel
          </Button>
          <Button
            icon={<IconCheckmark2Medium />}
            type="submit"
            variant="primary"
            disabled={!state.name.trim()}
            loading={state.status === 'saving'}
          >
            Save changes
          </Button>
        </div>
      </Form>
    </EditDatasetFormContext.Provider>
  );
}

function getInitialFormState(dataset: EditedDataset): EditDatasetFormState {
  return {
    name: dataset.name,
    description: dataset.description ?? '',
    schemas: {
      inputSchema: dataset.inputSchema ?? null,
      outputSchema: dataset.groundTruthSchema ?? null,
      requestContextSchema: dataset.requestContextSchema ?? null,
    },
    scorerIds: dataset.scorerIds ?? [],
    status: 'editing',
  };
}

function editDatasetFormReducer(state: EditDatasetFormState, action: EditDatasetFormAction): EditDatasetFormState {
  switch (action.type) {
    case 'setStringField':
      return { ...state, [action.field]: action.value };
    case 'updateSchemas': {
      const schemas = action.update(state.schemas);
      if (schemas === state.schemas) return state;
      return { ...state, schemas, validationError: undefined };
    }
    case 'setScorerIds':
      return { ...state, scorerIds: action.scorerIds };
    case 'saveStarted':
      return { ...state, status: 'saving', validationError: undefined };
    case 'saveFailed':
      return { ...state, status: 'editing', validationError: action.validationError };
    default:
      return state;
  }
}

/** How many existing items the API says fail the new schemas; 0 for any other failure. */
function failingItemsCount(error: unknown): number {
  if (typeof error !== 'object' || error === null || !('body' in error)) return 0;
  const { body } = error;
  if (typeof body !== 'object' || body === null || !('cause' in body)) return 0;
  const { cause } = body;
  if (typeof cause !== 'object' || cause === null || !('failingItems' in cause)) return 0;
  return Array.isArray(cause.failingItems) ? cause.failingItems.length : 0;
}
