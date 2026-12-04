---
'@mastra/react': minor
---

Added `FeedEventsProvider` to `@mastra/react/hooks/factory`. It holds a project's live feed and refreshes the board, decisions, session list and session activity when the feed says they changed. It reads the feed through `useFactory`, so it follows the host's `FactoryBasePathProvider`:

```tsx
import { FeedEventsProvider } from '@mastra/react/hooks/factory';

<FeedEventsProvider factoryProjectId={factoryProjectId}>{children}</FeedEventsProvider>;
```

The same entry point also exports `streamFeedEvents`, which reads the typed events from `Factory.feedEvents()` and drops a feed that goes 60 seconds without a frame or a ping.

`useDocumentVisible`, `useRecentlyVisible` and `HIDDEN_STREAM_GRACE_MS` come from the new `@mastra/react/hooks/shared` entry point:

```ts
// Before
import { useRecentlyVisible } from '@mastra/react/hooks/factory';

// After
import { useRecentlyVisible } from '@mastra/react/hooks/shared';
```

A session's pull request subscriptions are read under one key, so the sidebar and the session page share a single request, and `FeedEventsProvider` refreshes every open one. The key now starts with `'pull-request-subscriptions'`, and `factoryWebKeys.pullRequestSubscriptionsAll()` matches every provider, session and thread. There is no separate sidebar key: read `pullRequestSubscriptionsQueryOptions` wherever the subscriptions show.

```ts
// Before
factoryWebKeys.pullRequestSubscriptions('github', sessionId, threadId); // ['github', 'subscriptions', sessionId, threadId]
factoryWebKeys.sidebarPullRequestSubscriptions('github', sessionId, threadId); // a second read of the same route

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
