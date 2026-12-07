---
'@mastra/react': minor
---

Added `useAllDatasetVersions`, `useAllDatasets` and `useAllExperiments` to `@mastra/react/hooks/datasets`. Each loads every page of its list, for pickers, filters and summaries that need them all: a dataset's versions, every dataset, every experiment. The list is complete once `hasNextPage` is false. Each stops at a page that fails and keeps the records already loaded, so the caller can keep them usable, show an error and call `refetch` to try again. `useAllDatasets({ enabled: false })` only reads the cache and never loads another page.

```tsx
import { useAllDatasets } from '@mastra/react/hooks/datasets';

const datasets = useAllDatasets();

if (datasets.isPending) return <DatasetPickerSkeleton />;
if (datasets.error && !datasets.data) return <DatasetPickerError onRetry={() => void datasets.refetch()} />;
return (
  <>
    <DatasetPicker datasets={datasets.data ?? []} value={datasetId} onValueChange={setDatasetId} />
    {datasets.error && <DatasetPickerIncomplete onRetry={() => void datasets.refetch()} />}
  </>
);
```
