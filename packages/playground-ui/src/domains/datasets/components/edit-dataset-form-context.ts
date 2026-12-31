import type { DatasetRecord, UpdateDatasetParams } from '@mastra/client-js';
import { createContext, useContext } from 'react';
import type { Dispatch, ReactNode } from 'react';
import type { DatasetSchemas } from './schema-config/schema-config-section';

/** What saving the form changes on the dataset; the host adds which dataset it is. */
export type EditDatasetChanges = Omit<UpdateDatasetParams, 'datasetId'>;

export type EditedDataset = Pick<
  DatasetRecord,
  'name' | 'description' | 'inputSchema' | 'groundTruthSchema' | 'requestContextSchema' | 'scorerIds'
>;

export type EditDatasetFormState = {
  name: string;
  description: string;
  schemas: DatasetSchemas;
  scorerIds: string[];
  validationError?: string;
  status: 'editing' | 'saving';
};

export type EditDatasetFormAction =
  | { type: 'setStringField'; field: 'name' | 'description'; value: string }
  | { type: 'updateSchemas'; update: (schemas: DatasetSchemas) => DatasetSchemas }
  | { type: 'setScorerIds'; scorerIds: string[] }
  | { type: 'saveStarted' }
  | { type: 'saveFailed'; validationError?: string };

export const EditDatasetFormContext = createContext<
  { state: EditDatasetFormState; dispatch: Dispatch<EditDatasetFormAction>; hasSchemas: boolean } | undefined
>(undefined);

export function useEditDatasetForm() {
  const context = useContext(EditDatasetFormContext);
  if (!context) throw new Error('EditDatasetForm parts must be rendered inside <EditDatasetForm>.');
  return context;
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
