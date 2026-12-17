---
'@mastra/react': minor
---

Added `prefetchCardSessionPanel(queryClient, factory, card, options?)` to `@mastra/react/hooks/factory`. Call it from a route loader to start every read a card's session page opens with, under the keys `useCardSessionPanel` and the card's `useCardControls` read: the card, the board catalog, the decisions and who holds the cards, plus the run queue on a card's draft. Pass `{ workItemId }` for a card's draft or `{ sessionId }` for a session's thread, and `{ staleTime }` to replace each read's own freshness.

It resolves once the card and the catalog have answered, so a held navigation can wait for the header and panel. It never rejects: the page shows a read that failed. On a card's draft it resolves with the card, or `undefined` when the card is gone or couldn't be read, so you can chain your own reads on it:

```ts
void prefetchCardSessionPanel(queryClient, factory, { workItemId }).then(item =>
  item ? queryClient.prefetchQuery(workItemSessionRepositoryQueryOptions(factory, item)) : undefined,
);
```

`useCardSessionPanel` takes a new `draftedWorkItemId` option: the card whose draft started the open session. Until the session's own card is read, the page shows that card, so the card's header and panel stay through the first message. `workItemInSnapshot(board, workItemId)` returns the card a work-items read answered with, or `null`.
