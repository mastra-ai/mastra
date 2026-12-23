import type { DatasetItemJsonFieldProps } from './dataset-item-fields';
import { JsonItemField } from './json-item-field';

/** Free-form data kept with the item. */
export const DatasetItemMetadataField = (props: DatasetItemJsonFieldProps) => (
  <JsonItemField field="metadata" defaultLabel="Metadata (JSON, optional)" {...props} />
);
