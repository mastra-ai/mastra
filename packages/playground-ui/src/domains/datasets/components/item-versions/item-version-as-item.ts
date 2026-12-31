import type { DatasetItem } from '@mastra/client-js';
import type { DatasetItemVersion } from '@mastra/react/hooks/datasets';

/** A stored version of an item as the item it was, for `DatasetItemDetails`. */
export function itemVersionAsItem(version: DatasetItemVersion, datasetId: string): DatasetItem {
  return {
    id: version.id,
    datasetId,
    datasetVersion: version.datasetVersion,
    input: version.input,
    groundTruth: version.groundTruth,
    expectedTrajectory: version.expectedTrajectory,
    toolMocks: version.toolMocks,
    scorerIds: version.scorerIds,
    requestContext: version.requestContext,
    metadata: version.metadata,
    createdAt: version.createdAt,
    updatedAt: version.updatedAt,
  };
}
