---
'@mastra/react': minor
---

Added `FeedEventsProvider` to `@mastra/react/hooks/factory`. It holds a project's live feed and refreshes the board, decisions, session list and session activity when the feed says they changed. It reads the feed through `useFactory`, so it follows the host's `FactoryBasePathProvider`:

```tsx
import { FeedEventsProvider } from '@mastra/react/hooks/factory';

<FeedEventsProvider factoryProjectId={factoryProjectId}>{children}</FeedEventsProvider>;
```

The same entry point also exports `streamFeedEvents`, `readSSE`, `useDocumentVisible`, `useRecentlyVisible` and `HIDDEN_STREAM_GRACE_MS`.

Added `useSessionRunObserver` and `usePersonalModelDefaults` to the same entry point, so hosts read Factory data themselves and hand it to the shared session UI:

```tsx
import { usePersonalModelDefaults, useSessionRunObserver } from '@mastra/react/hooks/factory';

// Refreshes the session list when a run this tab saw in flight ends, and calls onRunFinished.
useSessionRunObserver(factoryProjectId, { onRunFinished: playDoneSound });

// The person's model packs and thinking default, for ManagedAgentSessionProvider's personalDefaults prop.
const personalDefaults = usePersonalModelDefaults();
```
