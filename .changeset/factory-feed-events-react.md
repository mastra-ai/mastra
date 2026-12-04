---
'@mastra/react': minor
---

Added `FeedEventsProvider` to `@mastra/react/hooks/factory`. It holds a project's live feed and refreshes the board, decisions, session list and session activity when the feed says they changed. It reads the feed through `useFactory`, so it follows the host's `FactoryBasePathProvider`:

```tsx
import { FeedEventsProvider } from '@mastra/react/hooks/factory';

<FeedEventsProvider factoryProjectId={factoryProjectId}>{children}</FeedEventsProvider>;
```

The same entry point also exports `streamFeedEvents`, which reads the typed events from `Factory.feedEvents()` and calls your handlers. A feed that falls silent fails through `Factory.feedEvents()`, and `FeedEventsProvider` opens a new one.

Removed `MoveAnswer` and `parseMoveAnswer` from `@mastra/react/hooks/factory`. You no longer parse `move` frames: `Factory.feedEvents()` returns them already read, typed as `FactoryMoveAnswer` from `@mastra/client-js`.

```ts
// Before: you read the raw frame text yourself
import { parseMoveAnswer, type MoveAnswer } from '@mastra/react/hooks/factory';
const answer: MoveAnswer | undefined = parseMoveAnswer(frame.data);

// After: client-js reads the frame and hands you the answer
import type { FactoryMoveAnswer } from '@mastra/client-js';
const reader = (await factory.feedEvents({ signal })).getReader();
const { value } = await reader.read();
if (value?.type === 'move') {
  const answer: FactoryMoveAnswer = value.answer;
}
```

`factoryWebKeys.pullRequestSubscriptions` keys now start with `'pull-request-subscriptions'`, and `factoryWebKeys.pullRequestSubscriptionsAll()` matches every provider, session and thread, so `FeedEventsProvider` refreshes every open read. Read `pullRequestSubscriptionsQueryOptions` wherever the subscriptions show, so a session in the sidebar and on its page shares one request.

```ts
// Before
factoryWebKeys.pullRequestSubscriptions('github', sessionId, threadId); // ['github', 'subscriptions', sessionId, threadId]

// After
factoryWebKeys.pullRequestSubscriptions('github', sessionId, threadId); // ['pull-request-subscriptions', 'github', sessionId, threadId]
queryClient.invalidateQueries({ queryKey: factoryWebKeys.pullRequestSubscriptionsAll() });
```

Added `useSessionRunObserver` and `usePersonalModelDefaults` to `@mastra/react/hooks/factory`, so hosts read Factory data themselves and hand it to the shared session UI:

```tsx
import { usePersonalModelDefaults, useSessionRunObserver } from '@mastra/react/hooks/factory';

// Refreshes the session list when a run this tab saw in flight ends, and calls onRunFinished.
useSessionRunObserver(factoryProjectId, { onRunFinished: playDoneSound });

// The person's model packs and thinking default, for ManagedAgentSessionProvider's personalDefaults prop.
const personalDefaults = usePersonalModelDefaults();
```
