import type { DatasetItemJsonFieldProps } from './dataset-item-fields';
import { JsonItemField } from './json-item-field';

/** Mocks served in place of running the tools. */
export const DatasetItemToolMocksField = (props: DatasetItemJsonFieldProps) => (
  <JsonItemField field="toolMocks" defaultLabel="Tool Mocks (JSON array, optional)" {...props} />
);
