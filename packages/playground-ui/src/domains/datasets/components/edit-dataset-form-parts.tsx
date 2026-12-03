'use client';
import type { DatasetRecord, UpdateDatasetParams } from '@mastra/client-js';
import { createContext, useContext, useReducer } from 'react';
import type { Dispatch, ReactNode } from 'react';
import { DEFAULT_SCORERS_HELPER_TEXT, DEFAULT_SCORERS_LABEL } from './default-scorers-copy';
import { ScorerSelector, ScorerSelectorError, ScorerSelectorSkeleton } from './experiment-trigger/scorer-selector';
import type { ScorerSelectorErrorProps, ScorerSelectorProps } from './experiment-trigger/scorer-selector';
import { SchemaConfigSection } from './schema-config/schema-config-section';
import type { DatasetSchemas, SchemaConfigSectionProps } from './schema-config/schema-config-section';
import { Button } from '@/ds/components/Button';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Form } from '@/ds/components/Form';
import { Input } from '@/ds/components/Input';
import { Notice } from '@/ds/components/Notice';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { toast } from '@/utils/toast';

/** What saving the form changes on the dataset; the host adds which dataset it is. */
export type EditDatasetChanges = Omit<UpdateDatasetParams, 'datasetId'>;

type EditedDataset = Pick<
  DatasetRecord,
  'name' | 'description' | 'inputSchema' | 'groundTruthSchema' | 'requestContextSchema' | 'scorerIds'
>;

type EditDatasetFormState = {
  name: string;
  description: string;
  schemas: DatasetSchemas;
  scorerIds: string[];
  validationError?: string;
  status: 'editing' | 'saving';
};

type EditDatasetFormAction =
  | { type: 'setStringField'; field: 'name' | 'description'; value: string }
  | { type: 'updateSchemas'; update: (schemas: DatasetSchemas) => DatasetSchemas }
  | { type: 'setScorerIds'; scorerIds: string[] }
  | { type: 'saveStarted' }
  | { type: 'saveFailed'; validationError?: string };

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

const EditDatasetFormContext = createContext<
  { state: EditDatasetFormState; dispatch: Dispatch<EditDatasetFormAction>; hasSchemas: boolean } | undefined
>(undefined);

function useEditDatasetForm() {
  const context = useContext(EditDatasetFormContext);
  if (!context) throw new Error('EditDatasetForm parts must be rendered inside <EditDatasetForm>.');
  return context;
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

export interface EditDatasetFormProps {
  dataset: EditedDataset;
  /** Saves the changes. A rejection listing failing items is shown inline; any other is toasted. */
  onSave: (changes: EditDatasetChanges) => Promise<void>;
  /** Leaves the form, after a save or a cancel. */
  onDone: () => void;
  /** The fields the host fills with its records: `EditDatasetForm.Scorers` and `EditDatasetForm.Schemas`, or their skeletons. */
  children?: ReactNode;
}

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

/** The dataset's default scorers, picked among the scorers the host loaded. */
export function EditDatasetFormScorers({ scorers }: Pick<ScorerSelectorProps, 'scorers'>) {
  const { state, dispatch } = useEditDatasetForm();
  return (
    <ScorerSelector
      scorers={scorers}
      selectedScorers={state.scorerIds}
      setSelectedScorers={scorerIds => dispatch({ type: 'setScorerIds', scorerIds })}
      disabled={state.status === 'saving'}
      label={DEFAULT_SCORERS_LABEL}
      helperText={DEFAULT_SCORERS_HELPER_TEXT}
    />
  );
}

/** The default scorers field while the host loads the scorers. */
export function EditDatasetFormScorersSkeleton() {
  return <ScorerSelectorSkeleton label={DEFAULT_SCORERS_LABEL} helperText={DEFAULT_SCORERS_HELPER_TEXT} />;
}

/** The default scorers field when the host could not load the scorers. */
export function EditDatasetFormScorersError({ onRetry }: Pick<ScorerSelectorErrorProps, 'onRetry'>) {
  return (
    <ScorerSelectorError label={DEFAULT_SCORERS_LABEL} helperText={DEFAULT_SCORERS_HELPER_TEXT} onRetry={onRetry} />
  );
}

/** The dataset's schemas, importable from the workflows the host loaded. */
export function EditDatasetFormSchemas(props: Pick<SchemaConfigSectionProps, 'workflows' | 'onLoadWorkflowSchema'>) {
  const { state, dispatch, hasSchemas } = useEditDatasetForm();
  return (
    <SchemaConfigSection
      {...props}
      value={state.schemas}
      onChange={update => dispatch({ type: 'updateSchemas', update })}
      disabled={state.status === 'saving'}
      defaultOpen={hasSchemas}
    />
  );
}
