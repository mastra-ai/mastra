import type { DatasetItemJsonFieldProps } from './dataset-item-fields';
import { JsonItemField } from './json-item-field';

/** What the target receives when the item runs. */
export const DatasetItemInputField = (props: DatasetItemJsonFieldProps) => (
  <JsonItemField field="input" defaultLabel="Input (JSON)" required {...props} />
);
