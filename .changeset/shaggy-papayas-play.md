---
'@mastra/playground-ui': patch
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

`CardSessionFrame` hands `sessionCard` to the session panel and tab title below it through `SessionCardContext`. `SessionHost.data.useSessionCard` and `CardPanelHost.useCardRepository` are removed.
