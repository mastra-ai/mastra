---
'@mastra/playground-ui': minor
'@mastra/react': minor
---

Factory board components no longer fetch: the host reads the data with `@mastra/react` hooks and passes values, promise callbacks and slots.

Before:

```tsx
import { BoardContent, prefetchBoardContent, useNewBoard } from '@mastra/playground-ui/domains/factory';

<BoardContent factoryProjectId={id} definition={board} host={host} />;
prefetchBoardContent(queryClient, factory, { board, searchParams });
```

After:

```tsx
import { BoardContent, boardPhasesRequestFromSearch, useBoardRequest } from '@mastra/playground-ui/domains/factory';
import { prefetchBoardContent, useBoardDecisionsQuery, useNewBoard } from '@mastra/react/hooks/factory';

if (!data) return <BoardContent.Skeleton definition={board} layout={layout} />;
<BoardContent factoryProjectId={id} definition={board} request={request} host={host} data={data} actions={actions} phaseSetup={phase => <PhaseSetup phase={phase} />} />;
prefetchBoardContent(queryClient, factory, { board, view: boardPhasesRequestFromSearch(board, searchParams) });
```

- Moved to `@mastra/react/hooks/factory`: `prefetchBoardContent`, `boardDecisionsQueryOptions`, `useBoardDecisions`, `useItemDecisions`, `useAttentionReasons`, `boardActivityQueryOptions`, `useBoardActivity`, `useNewBoard`.
- Removed from playground-ui: `AutoStartSwitch`, `BoardPhaseSetupHoverCard`, `usePhaseArrivals` (use `phaseArrivals`), `useBoardItems` (use `useCardMoves`), `boardLoadingStages`.
- `WorkItemCard` and `RunQueueIndicator` take `boards`; `LoadMoreSentinel` takes `onLoadMore: () => Promise<unknown>`; `StartsToggle` drops `pending`/`failed` and its `onChange` returns a promise; `BoardPhaseSetupCard` takes `rules` and `starts` slots; `BoardStageCards` takes a `placeholder` slot instead of loading/failure props; `BoardHost.intake` is `{ fed, unrouted }`.
- New compound parts: `BoardContent.Skeleton`, `BoardContent.Error`, `BoardStages.Skeleton`, `PhaseArrivalRules.Skeleton`, `PhaseArrivalRules.Error`.
