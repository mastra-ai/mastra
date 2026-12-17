import type { DatasetItemJsonFieldProps } from './dataset-item-fields';
import { JsonItemField } from './json-item-field';

/** The expected answer scorers compare against. */
export const DatasetItemGroundTruthField = (props: DatasetItemJsonFieldProps) => (
  <JsonItemField field="groundTruth" defaultLabel="Ground Truth (JSON, optional)" {...props} />
);
