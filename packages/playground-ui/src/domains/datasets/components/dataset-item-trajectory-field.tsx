import type { DatasetItemJsonFieldProps } from './dataset-item-fields';
import { JsonItemField } from './json-item-field';

/** The steps the target should take, as JSON. */
export const DatasetItemTrajectoryField = (props: DatasetItemJsonFieldProps) => (
  <JsonItemField field="expectedTrajectory" defaultLabel="Expected Trajectory (JSON, optional)" {...props} />
);
