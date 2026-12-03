---
'@mastra/playground-ui': minor
'@mastra/react': minor
---

Factory board components no longer fetch. A host reads the board with `useBoardContent` from `@mastra/react` and passes values, promise callbacks and slots to `BoardContent`.

Before:

```tsx
import { BoardContent, prefetchBoardContent, useNewBoard } from '@mastra/playground-ui/domains/factory';

<BoardContent factoryProjectId={id} kind={board.id} definition={board} host={host} />;
prefetchBoardContent(queryClient, factory, { board, searchParams });
```

After:

```tsx
import { BoardContent, boardPhasesRequestFromSearch, useBoardRequest } from '@mastra/playground-ui/domains/factory';
import { prefetchBoardContent, useBoardContent, useNewBoard } from '@mastra/react/hooks/factory';

const request = useBoardRequest({ factoryProjectId: id, definition: board, viewer: host.viewer });
const { phases, chrome, data, actions } = useBoardContent(id, board.id, request, host.viewer?.userId);
if (phases.isError) return <BoardContent.Error error={phases.error} onRetry={() => void phases.refetch()} />;
if (!data) {
  return (
    <BoardContent.Skeleton definition={board} request={request} host={host} data={chrome} phaseSetup={phaseSetup} />
  );
}
return (
  <BoardContent
    factoryProjectId={id}
    definition={board}
    request={request}
    host={host}
    data={data}
    actions={actions}
    phaseSetup={phaseSetup}
  />
);

prefetchBoardContent(queryClient, factory, { board, view: boardPhasesRequestFromSearch(board, searchParams) });
```

**`@mastra/react/hooks/factory`**

- New hooks:
  - `useBoardContent` returns the board's `phases` query, the `chrome` the skeleton shows, the `data` and the `actions`;
  - `usePhaseAutoStart(factoryProjectId, board, phase)` returns `{ autoStart, autoStartWhen, setAutoStart }` for `StartsToggle`.
- Moved from playground-ui: `prefetchBoardContent`, `boardDecisionsQueryOptions`, `useBoardDecisions`, `useItemDecisions`, `useAttentionReasons`, `boardActivityQueryOptions`, `useBoardActivity`, `useNewBoard`.
- `useNewBoard`'s `access` is now the intake routes query result: read `access.data?.canEdit`.
- `prefetchBoardContent` takes `view` instead of `searchParams`.

**`@mastra/playground-ui`**

- `BoardContent`:
  - takes `request`, `data`, `actions` and `phaseSetup`, plus an optional `intakePlaceholder` slot;
  - no longer takes `kind`;
  - gains `BoardContent.Skeleton`, which shows the real toolbar and phase setups while the cards load, and `BoardContent.Error`.
- `BoardHost.intake` is `{ fed, unrouted }`. Show pending or failed intake through `intakePlaceholder`.
- `useBoardComposer(definition, { createItem, updateItem, transition })` replaces `useBoardComposer(factoryProjectId, definition)`.
- `useCardMoves({ boards, kind, items, transition, onFailure? })` replaces `useBoardItems({ factoryProjectId, kind, items })`.
- `BoardPhaseSetup` takes `arriving` (a count) and `agents` instead of `factoryId` and `phases`.
- `BoardPhaseSetupCard` takes `rules` and `starts` slots. Put `PhaseArrivalRules` (with `.Skeleton` and `.Error`) and `StartsToggle` in them.
- `StartsToggle` drops `pending` and `failed`. Its `onChange` returns a promise, and the toggle shows saving and failure itself.
- `LoadMoreSentinel.onLoadMore` returns a promise and shows the page loading until it settles. It keeps loading page after page while the end of the list stays in view.
- `RunQueueIndicator` takes `boards`, and its `queue` prop is required.
- `WorkItemCard` and `WorkItemMenuItems` take `boards`; `WorkItemCardRows` and `WorkItemListRow` take `board`.
- `BoardColumnHeader` takes a `badge` slot.
- `BoardListGroup`'s `count` is a `ReactNode`, with a new `countLabel`.
- `BoardStageCards` takes a `placeholder` slot instead of loading and failure props.
- New exports: `BoardStages.Skeleton`, `BoardStageCardsError`, `BoardToolbarSkeleton`, `BoardColumnTaskBadge`, `PhaseArrivalRules`, `phaseArrivals`, `useBoardRequest`, `boardPhasesRequestFromSearch`.
- Removed:
  - `AutoStartSwitch`: use `StartsToggle` with `usePhaseAutoStart`;
  - `BoardPhaseSetupHoverCard`;
  - `usePhaseArrivals`: use `phaseArrivals`;
  - `useBoardItems`: use `useCardMoves`;
  - `boardLoadingStages`.
