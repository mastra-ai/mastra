---
'@mastra/react': minor
---

Added `FeedEventsProvider` to `@mastra/react/hooks/factory`. It holds a project's live feed and refreshes the board, decisions, session list and session activity when the feed says they changed. It reads the feed through `useFactory`, so it follows the host's `FactoryBasePathProvider`:

```tsx
import { FeedEventsProvider } from '@mastra/react/hooks/factory';

<FeedEventsProvider factoryProjectId={factoryProjectId}>{children}</FeedEventsProvider>;
```

The same entry point also exports `streamFeedEvents`, `readSSE`, `useDocumentVisible`, `useRecentlyVisible` and `HIDDEN_STREAM_GRACE_MS`.
