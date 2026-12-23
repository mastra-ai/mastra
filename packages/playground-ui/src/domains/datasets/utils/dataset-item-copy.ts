import type { AddDatasetItemParams, CreateDatasetParams, DatasetItem } from '@mastra/client-js';
import { isExpectedTrajectory, isRecord, isToolMocks } from './item-payload-guards';

/** What a copy of a dataset item carries: everything that makes the item, not the dataset it lives in. */
export type DatasetItemCopy = Omit<AddDatasetItemParams, 'datasetId'>;

/** What the copy dialogs ask for a new dataset. */
export type NewDatasetFields = Pick<CreateDatasetParams, 'name' | 'description'>;

/** Where a copy stands: listing the source's items, creating the new dataset, or copying the items one by one. */
export interface DatasetCopyProgress {
  phase: 'listing' | 'creating' | 'copying';
  current: number;
  total: number;
}

/** Reports the progress of a copy, e.g. to a dialog's progress bar. */
export type OnDatasetCopyProgress = (progress: DatasetCopyProgress) => void;

/** The fields to add a copy of the item to another dataset. */
export function copyOfItem(item: DatasetItem): DatasetItemCopy {
  const copy: DatasetItemCopy = { input: item.input, groundTruth: item.groundTruth };
  const { expectedTrajectory } = item;
  // The guard also accepts an absent trajectory; the copy leaves it out then.
  if (expectedTrajectory != null && isExpectedTrajectory(expectedTrajectory))
    copy.expectedTrajectory = expectedTrajectory;
  if (isToolMocks(item.toolMocks)) copy.toolMocks = item.toolMocks;
  if (item.unmockedToolPolicy != null) copy.unmockedToolPolicy = item.unmockedToolPolicy;
  if (isRecord(item.requestContext)) copy.requestContext = item.requestContext;
  if (isRecord(item.metadata)) copy.metadata = item.metadata;
  return copy;
}
