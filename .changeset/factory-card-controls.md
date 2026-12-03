---
'@mastra/react': minor
---

Added `useCardControls(factoryProjectId, viewerId, { runQueue })` to `@mastra/react/hooks/factory`. It reads who holds a project's cards, their decisions and, with `runQueue`, the run queue, and returns the moves and decisions a card's stage bar and draft actions make. Pass the result as `controls` to playground-ui's `CardDraftView`, `CardPanelStageBar` and `CardDraftEmptyState`. Pass an undefined project to read nothing while no card shows.

```tsx
import { useCardControls } from '@mastra/react/hooks/factory';

const controls = useCardControls(item ? factoryProjectId : undefined, viewerId, { runQueue: true });

<CardDraftView item={item} board={board} start={start} controls={controls} />;
```

The types are `CardControlReads`, `CardControlValues`, `CardControlWrites` and `CardControlOptions`. A route loader can start its reads with `boardCatalogQueryOptions`, `boardDecisionsQueryOptions`, `sessionActivityQueryOptions` and `runQueueQueryOptions`.

Added `useCardSessionPanel(factoryProjectId, options)` to `@mastra/react/hooks/factory`. It reads a card's session page at once: the card a draft starts a session for, or the card holding the open thread, the card's moves, and whether each part of the panel is still read or failed. Pass the result as `panel` to playground-ui's `CardSessionFrame`, which picks each part's skeleton, error or data.

```tsx
import { useCardSessionPanel } from '@mastra/react/hooks/factory';

const panel = useCardSessionPanel(factoryProjectId, {
  workItemId, // the card a draft route starts a session for
  sessionId,
  threadId,
  viewerId,
  session, // optional: the open session's { title, userThread, loading }
  subscriptions, // optional: useSessionSubscriptions(sessionId, threadId, repository)
});

<CardSessionFrame panel={panel} workspacePath={workspacePath} />;
```

`session` and `subscriptions` are optional host values: hosts without these routes omit the value. The types are `CardSessionPanel`, `CardSessionPanelOptions`, `CardSessionPanelPart`, `CardSessionPanelOverview`, `CardSessionDraft` and `OpenSessionRead`. A route loader can prefetch the page with `workItemQueryOptions`, `sessionWorkItemsQueryOptions`, `boardCatalogQueryOptions`, `boardDecisionsQueryOptions` and `sessionActivityQueryOptions`.
