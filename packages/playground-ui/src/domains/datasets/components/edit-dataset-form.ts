import {
  EditDatasetFormRoot,
  EditDatasetFormSchemas,
  EditDatasetFormScorers,
  EditDatasetFormScorersError,
  EditDatasetFormScorersSkeleton,
} from './edit-dataset-form-parts';
import { SchemaConfigSectionError, SchemaConfigSectionSkeleton } from './schema-config/schema-config-section';

/**
 * The dataset edit form as a compound component that never fetches.
 *
 * @example
 * <EditDatasetForm dataset={dataset} onSave={save} onDone={goBack}>
 *   <ScorersField />  // the host's: `EditDatasetForm.Scorers`, `.ScorersSkeleton` or `.ScorersError`
 *   <SchemasField />  // the host's: `EditDatasetForm.Schemas`, `.SchemasSkeleton` or `.SchemasError`
 * </EditDatasetForm>
 */
export const EditDatasetForm = Object.assign(EditDatasetFormRoot, {
  Scorers: EditDatasetFormScorers,
  ScorersSkeleton: EditDatasetFormScorersSkeleton,
  ScorersError: EditDatasetFormScorersError,
  Schemas: EditDatasetFormSchemas,
  SchemasSkeleton: SchemaConfigSectionSkeleton,
  SchemasError: SchemaConfigSectionError,
});
export type { EditDatasetChanges, EditDatasetFormProps } from './edit-dataset-form-parts';
