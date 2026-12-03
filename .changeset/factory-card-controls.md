---
'@mastra/react': minor
---

Added `useCardControls(factoryProjectId, viewerId, { runQueue })` to `@mastra/react/hooks/factory`. It reads who holds a project's cards, their decisions and, with `runQueue`, the run queue, and returns the moves and decisions a card's stage bar and draft actions make. Pass the result as `controls` to playground-ui's `CardSessionFrame` and `CardDraftView`. Pass an undefined project to read nothing while no card shows.

```tsx
import { useCardControls } from '@mastra/react/hooks/factory';

const controls = useCardControls(card ? factoryProjectId : undefined, viewerId);

<CardSessionFrame sessionCard={sessionCard} controls={controls} />;
```

The types are `CardControlReads`, `CardControlValues`, `CardControlWrites` and `CardControlOptions`. A route loader can start its reads with `boardCatalogQueryOptions`, `boardDecisionsQueryOptions`, `sessionActivityQueryOptions` and `runQueueQueryOptions`.
