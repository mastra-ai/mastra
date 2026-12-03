---
'@mastra/react': minor
---

Added `useAllDatasetVersions`, `useAllDatasets` and `useAllExperiments` to `@mastra/react/hooks/datasets`. Each loads every page of its list, for pickers, filters and summaries that need them all: a dataset's versions, every dataset, every experiment. Each stops at a page that fails and keeps the records already loaded, so the caller can show an error and call `refetch` to try again.

```tsx
import { useAllDatasets } from '@mastra/react/hooks/datasets';

const datasets = useAllDatasets();

if (datasets.isPending) return <DatasetPickerSkeleton />;
if (datasets.error && !datasets.data) return <DatasetPickerError onRetry={() => void datasets.refetch()} />;
return <DatasetPicker datasets={datasets.data ?? []} value={datasetId} onValueChange={setDatasetId} />;
```
