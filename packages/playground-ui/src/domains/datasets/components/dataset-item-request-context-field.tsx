import type { DatasetItemJsonFieldProps } from './dataset-item-fields';
import { JsonItemField } from './json-item-field';

/** Values passed to the target when the item runs. */
export const DatasetItemRequestContextField = (props: DatasetItemJsonFieldProps) => (
  <JsonItemField field="requestContext" defaultLabel="Request Context (JSON, optional)" {...props} />
);
