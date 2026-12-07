---
'@mastra/playground-ui': minor
---

Added shared card session views to the Factory domain. `CardSessionFrame` shows a card's stage bar and card panel above its session, and `CardDraftView` shows a card's draft when the card has no session yet. They take values, not query results: the host calls the `@mastra/react` Factory hooks and picks what shows, `CardDraftView.Skeleton` while the card loads, `CardDraftView.Error` when it failed, `CardDraftView.NotFound` when it was deleted, then `CardDraftView` with the card.

The host must set `SessionHost.workItemId` to the card while the route is the card's draft.

```tsx
import { CardDraftOverview, CardDraftView, CardSessionFrame } from '@mastra/playground-ui/domains/factory/card-session';
import { useDraftCard, useSessionCard } from '@mastra/react/hooks/factory';

const { card, catalog, item, board } = useDraftCard(factoryProjectId, workItemId);
const sessionCard = useSessionCard(factoryProjectId, sessionId, threadId);

<CardSessionFrame
  draft={{ item, board }}
  draftOverview={
    item &&
    (repositoryLoading ? (
      <CardDraftOverview.Skeleton />
    ) : (
      <CardDraftOverview item={item} boards={catalog.data ?? catalog.error ?? []} repository={repositoryOrError} />
    ))
  }
  sessionCard={sessionCard}
  workspacePath={workspacePath}
  projectFailed={projectFailed}
  viewerId={viewerId}
>
  {children}
</CardSessionFrame>;

// The draft page
if (card.isLoadingError) return <CardDraftView.Error message={card.error.message} onRetry={() => card.refetch()} />;
if (card.data === null) return <CardDraftView.NotFound backSlot={<Link to={boardPath}>Back to the board</Link>} />;
if (!item) return <CardDraftView.Skeleton />;
return (
  <CardDraftView item={item} board={board} start={start} viewerId={viewerId} emptyThreadState={<EmptyThreadState />} />
);
```

A draft opening into its thread keeps its transcript through `TranscriptContinuationContext`, `useContinueIntoThread`, `useTranscriptKey` and `continuesTranscript`, exported from `@mastra/playground-ui/domains/factory/session/thread`. Without the provider, opening a draft's thread just navigates.

**Migration**

`useHostSessionCard` and `SessionHost.data.useSessionCard` are removed. Call `useSessionCard` from `@mastra/react/hooks/factory` in the host and pass the result as `sessionCard` to `CardSessionFrame`. Outside `CardSessionFrame`, wrap the tree in `SessionCardContext` and read it with `useOpenSessionCard`.

Before:

```tsx
const data: SessionHostData = {
  // ...
  useSessionCard: function useRoutedSessionCard() {
    const { factoryProjectId, sessionId, threadId } = useSessionHost();
    return useSessionCard(factoryProjectId, sessionId, threadId);
  },
};

const card = useHostSessionCard();
```

After:

```tsx
// In the host page
const sessionCard = useSessionCard(factoryProjectId, sessionId, threadId);

<CardSessionFrame sessionCard={sessionCard}>
  <SessionTitle />
</CardSessionFrame>;
// or
<SessionCardContext.Provider value={sessionCard}>
  <SessionTitle />
</SessionCardContext.Provider>;

// In a component rendered inside the frame or the provider
function SessionTitle() {
  const { item } = useOpenSessionCard();
  return <h1>{item?.title}</h1>;
}
```
