import type { DatasetRecord } from '@mastra/client-js';
import {
  DatasetTagsEditor,
  DatasetTagsEditorSkeleton,
  getAllDatasetTags,
} from '@mastra/playground-ui/domains/datasets';
import { useDatasetMutations, useDatasets } from '@mastra/react/hooks/datasets';

/** The dataset's tags. It lists every known tag (one shared request) and saves the tags through the client. */
export function DatasetTagsField({ dataset }: { dataset: DatasetRecord }) {
  const datasets = useDatasets();
  const { updateDataset } = useDatasetMutations();
  const tags = dataset.tags ?? [];
  const saveTags = async (next: string[]) => {
    await updateDataset.mutateAsync({ datasetId: dataset.id, tags: next });
  };

  if (datasets.isLoading) return <DatasetTagsEditorSkeleton tags={tags} />;
  // Without the other datasets, the dataset's own tags are the only ones known.
  const knownTags = datasets.data ? getAllDatasetTags(datasets.data.datasets) : tags;
  return <DatasetTagsEditor tags={tags} knownTags={knownTags} onTagsChange={saveTags} />;
}
