import { EditDatasetFormRoot } from './edit-dataset-form-root';
import { EditDatasetFormSchemas } from './edit-dataset-form-schemas';
import { EditDatasetFormScorers } from './edit-dataset-form-scorers';
import { EditDatasetFormScorersError } from './edit-dataset-form-scorers-error';
import { EditDatasetFormScorersSkeleton } from './edit-dataset-form-scorers-skeleton';
import { SchemaConfigSectionError } from './schema-config/schema-config-section-error';
import { SchemaConfigSectionSkeleton } from './schema-config/schema-config-section-skeleton';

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
export type { EditDatasetChanges, EditDatasetFormProps } from './edit-dataset-form-context';
