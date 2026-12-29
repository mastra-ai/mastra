---
'@mastra/react': minor
---

Added `storedPromptBlocksQueryOptions`, `infiniteDatasetsQueryOptions` and `allExperimentsQueryOptions`, so an app can load these lists before their page is on screen, for example from a route loader. `useStoredPromptBlocks`, `useInfiniteDatasets` and `useAllExperiments` use the same options, so they show what was loaded at once and don't ask for it again while it is fresh (the `staleTime` of your `QueryClient`).

```ts
import { infiniteDatasetsQueryOptions } from '@mastra/react/hooks/datasets';
import { storedPromptBlocksQueryOptions } from '@mastra/react/hooks/prompt-blocks';

void queryClient.prefetchQuery(storedPromptBlocksQueryOptions(client, { page: 0, perPage: 10 }));
void queryClient.prefetchInfiniteQuery(infiniteDatasetsQueryOptions(client));
```
