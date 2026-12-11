---
'@mastra/playground-ui': minor
---

A card's header and panel now stay on screen through its first message. Before, they disappeared and came back when the thread opened, while the session's own card was still loading. To get this, pass `useContinuedCardDraftId()` as `draftedWorkItemId` to `useCardSessionPanel`, in the component that renders `CardSessionFrame`:

```tsx
import { CardSessionFrame, useContinuedCardDraftId } from '@mastra/playground-ui/domains/factory/card-session';

const draftedWorkItemId = useContinuedCardDraftId();
const panel = useCardSessionPanel(factoryId, { workItemId, sessionId, threadId, draftedWorkItemId, viewerId });
return <CardSessionFrame panel={panel}>{children}</CardSessionFrame>;
```

`useContinuedCardDraftId()` reads the card from the navigation the draft opens its thread with, so `SessionHost.location.state` must be your router's navigation state. That navigation's `continuesTranscript` state now holds the card's id instead of `true`. Use `continuedCardDraftId(state)` to read it outside React.

New in `@mastra/playground-ui/domains/factory/card-session`, for hosts that draw a card's draft page:

- `useDraftedCardId()` returns the card the page's draft opened on. It keeps that card after the draft's thread takes over the route, so the page keeps drawing the same transcript.
- `useDraftedCardView(draft)` takes `useDraftCard`'s result and returns what the page shows: `error`, `not-found`, `loading`, or `ready` with the card. While the route is still the card's draft, a card that can't be read or no longer exists shows why. After the thread takes over, the page keeps the last card it drew, so the conversation stays even if the card is deleted.

New in `@mastra/playground-ui/domains/factory/session/thread`: `holdsThreadNavigation(state)` tells your router whether a navigation should wait for the thread's reads. It's true when a draft opens a card's session that someone else started, and false when a first message opens the thread, so the message shows right away. `continuedCardDraftId(state)` returns the card whose draft the navigation continues.
