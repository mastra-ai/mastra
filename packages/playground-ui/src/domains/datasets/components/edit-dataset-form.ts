import {
  EditDatasetFormRoot,
  EditDatasetFormSchemas,
  EditDatasetFormScorers,
  EditDatasetFormScorersSkeleton,
} from './edit-dataset-form-parts';
import { SchemaConfigSectionSkeleton } from './schema-config/schema-config-section';

/**
 * The dataset edit form as a compound component that never fetches.
 *
 * @example
 * <EditDatasetForm dataset={dataset} onSave={save} onDone={goBack}>
 *   <ScorersField />  // the host's: `EditDatasetForm.Scorers` or `.ScorersSkeleton`
 *   <SchemasField />  // the host's: `EditDatasetForm.Schemas` or `.SchemasSkeleton`
 * </EditDatasetForm>
 */
export const EditDatasetForm = Object.assign(EditDatasetFormRoot, {
  Scorers: EditDatasetFormScorers,
  ScorersSkeleton: EditDatasetFormScorersSkeleton,
  Schemas: EditDatasetFormSchemas,
  SchemasSkeleton: SchemaConfigSectionSkeleton,
});
export type { EditDatasetChanges, EditDatasetFormProps } from './edit-dataset-form-parts';
