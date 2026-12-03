---
'@mastra/react': minor
---

Added `useAllDatasetVersions` to `@mastra/react/hooks/datasets`. It loads every page of a dataset's versions, for pickers and toolbars that list them all. It stops at a page that fails and keeps the versions already loaded, so the caller can show an error and call `refetch` to try again.

```tsx
import { useAllDatasetVersions } from '@mastra/react/hooks/datasets';

const versions = useAllDatasetVersions({ datasetId });

if (versions.isPending) return <DatasetVersionsSkeleton />;
if (versions.error && !versions.data) return <DatasetVersionsError onRetry={() => void versions.refetch()} />;
```
