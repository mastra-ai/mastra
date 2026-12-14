---
'@mastra/react': patch
---

A Factory card opened from the board now shows at once instead of waiting on its own read. `useDraftCard`, `useWorkItemQuery` and `prefetchCardSessionPanel` take the card from any read the same `QueryClient` already holds (a board view, a session's cards) and read it again only once that read is stale. A card no held read lists is read as before.

`workItemQueryOptions(factory, workItemId, queryClient?)` takes an optional `queryClient` for the same behavior when you build the query yourself:

```ts
void queryClient.prefetchQuery(workItemQueryOptions(factory, workItemId, queryClient));
```
