import type { DatasetRecord } from '@mastra/client-js';
import {
  DatasetTagsEditor,
  DatasetTagsEditorSkeleton,
  getAllDatasetTags,
} from '@mastra/playground-ui/domains/datasets';
import { useDatasetMutations, useAllDatasets } from '@mastra/react/hooks/datasets';

/** The dataset's tags. It lists every known tag (one shared request) and saves the tags through the client. */
export function DatasetTagsField({ dataset }: { dataset: DatasetRecord }) {
  const datasets = useAllDatasets();
  const { updateDataset } = useDatasetMutations();
  const tags = dataset.tags ?? [];
  const saveTags = async (next: string[]) => {
    await updateDataset.mutateAsync({ datasetId: dataset.id, tags: next });
  };

  if (datasets.isPending) return <DatasetTagsEditorSkeleton tags={tags} />;
  // Without the other datasets, the dataset's own tags are the only ones known.
  const knownTags = datasets.data ? getAllDatasetTags(datasets.data) : tags;
  return <DatasetTagsEditor tags={tags} knownTags={knownTags} onTagsChange={saveTags} />;
}
