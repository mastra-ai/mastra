---
'@mastra/playground-ui': minor
---

Added shared card session views to the Factory domain. `CardSessionFrame` shows a card's stage bar and card panel above its session, and `CardDraftView` shows a card's draft when the card has no session yet. The host reads the card with the `@mastra/react` Factory hooks and passes the results in as props; the views don't fetch.

```tsx
import { CardDraftView, CardSessionFrame } from '@mastra/playground-ui/domains/factory/card-session';
import { useDraftCard, useSessionCard } from '@mastra/react/hooks/factory';

const draft = useDraftCard(factoryProjectId, workItemId);
const sessionCard = useSessionCard(factoryProjectId, sessionId, threadId);

<CardSessionFrame
  draft={draft}
  draftRepository={draftRepository}
  sessionCard={sessionCard}
  workspacePath={workspacePath}
  projectFailed={projectFailed}
  viewerId={viewerId}
>
  <CardDraftView draft={draft} start={start} viewerId={viewerId} emptyThreadState={<EmptyThreadState />} />
</CardSessionFrame>;
```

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
const sessionCard = useSessionCard(factoryProjectId, sessionId, threadId);

<CardSessionFrame sessionCard={sessionCard}>{children}</CardSessionFrame>;
// or
<SessionCardContext.Provider value={sessionCard}>{children}</SessionCardContext.Provider>;

const card = useOpenSessionCard();
```

`CardPanelHost.useCardRepository` is removed. Read the repository in the host and pass it as `draftRepository` to `CardSessionFrame`.
