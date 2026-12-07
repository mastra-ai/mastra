---
'@mastra/playground-ui': minor
---

The Factory card panel now takes values, callbacks and slots instead of query hooks. No card panel component reads from the server or takes a loading or failure flag: the host reads the data, passes the values in, and picks each part's `Skeleton` or error part. A card's moves and decisions come in as `controls`, read with `useCardControls` from `@mastra/react/hooks/factory`. A card's session page reads everything at once with `useCardSessionPanel` from `@mastra/react/hooks/factory`, and `CardSessionFrame` picks the parts from it.

**`CardPanelHost`**

`useLiveSessions`, `useSourceDescription`, `workspaceSkeleton` and `sessionSubscriptions` are removed, and so is the `CardSourceDescriptionQuery` type. The host keeps `LinkComponent`, `relatedCardHref` and `cardRunState`.

Before:

```tsx
const host: CardPanelHost = {
  LinkComponent,
  relatedCardHref,
  useLiveSessions: sessionIds => useLiveSessionsQuery(sessionIds),
  useSourceDescription: (item, repository) => useSourceDescriptionQuery(item, repository),
  workspaceSkeleton: <WorkspaceSectionSkeleton />,
  sessionSubscriptions,
};
```

After:

```tsx
const host: CardPanelHost = { LinkComponent, relatedCardHref, cardRunState };
// Live sessions go to `CardPanelOverview`/`SessionPanelOverview` as `liveSessions`, the source's body as
// `description`, the workspace skeleton to `CardPanelOverviewSkeleton`'s `workspace`.
```

**`SessionCardState` and `NO_SESSION_CARD`**

They no longer carry `loading`, `failed`, `boardsLoading` and `boardsFailed`. `useSessionCard` from `@mastra/react/hooks/factory` still returns them, for the host to pick parts with.

Before: `{ item, sessionItems, board, boards, loading, failed, boardsLoading, boardsFailed }`

After: `{ item, sessionItems, board, boards }`

**`CardSessionFrame`**

It takes the card session's values as `panel`, from `useCardSessionPanel` in `@mastra/react/hooks/factory`, and picks the header and side panel parts itself: the stage bar or a note next to the stage, the panel heading or its skeleton, the panel body or its skeleton, and each section's error. The host passes only host values and slots:

- `panel`: the values from `useCardSessionPanel`.
- `workspacePath?`: the open session's workspace. The side panel shows only for a thread that has one.
- `stageNote?`: why the stage can't be moved besides the board, for example "Couldn't load the factory". "Board not installed", then "Couldn't load the board", come first.
- `liveSessions?`: the sessions out of `relatedSessionIds(item, sessionItems)` the viewer can still open. Hosts that can't tell omit the value, and related cards link to their boards.
- `description?: (item, { repository, failed }) => ReactNode`: the card's body, for example read from its source. Without it the panel shows the card's own description.
- `draftOverview?: (item, { boards, boardsError }) => ReactNode`: a draft panel body with more of the card, for example its repository. Without it the panel shows `CardDraftOverview`.
- `contextMenu?`, `sessionMenu?` and `renderViewer?`, as before.

Removed: `draft`, `draftOverview` as a node, `sessionCard`, `projectFailed`, `viewerId`, `session`, and the `CardSessionFrameOptions` type. `useCardSessionFrame` and `useCardDraftFrame` are no longer exported.

Before:

```tsx
<CardSessionFrame
  draft={workItemId ? { item: draft.item, board: draft.board } : undefined}
  sessionCard={sessionCard}
  workspacePath={workspacePath}
  projectFailed={project.isLoadingError}
  viewerId={viewerId}
  session={{ title, loading, userThread }}
/>
```

After:

```tsx
const panel = useCardSessionPanel(factoryProjectId, { workItemId, sessionId, threadId, viewerId });

<CardSessionFrame panel={panel} workspacePath={workspacePath} />;
```

A host that reads the session's own record or its repository passes them to `useCardSessionPanel` as `session` and `subscriptions`. Hosts without these routes omit the value.

**`CardDraftView`**

`viewerId` is replaced by `controls?: CardControls`. Without it, the draft offers no actions.

Before: `<CardDraftView item={item} board={board} start={start} viewerId={viewerId} />`

After: `<CardDraftView item={item} board={board} start={start} controls={useCardControls(factoryProjectId, viewerId, { runQueue: true })} />`

**`CardPanelStageBar`, `CardDraftEmptyState` and `CardDraftActions`**

They take `controls: CardControls` instead of `factoryProjectId` and `currentUserId`, and no longer read the boards, decisions, session activity or run queue. `CardPanelStageBar`'s `repository` and `subscriptions` are now optional. `CardDraftEmptyState` takes `controls: CardControls | undefined` and leaves the actions out without it.

Before: `<CardPanelStageBar item={item} sessionItems={items} board={board} factoryProjectId={id} currentUserId={viewerId} repository={slug} subscriptions={subscriptions} />`

After: `<CardPanelStageBar item={item} sessionItems={items} board={board} controls={controls} repository={slug} subscriptions={subscriptions} />`

**`SessionCardStageBar`** is removed. Pass `panel` to `CardSessionFrame`, or render `CardPanelStageBar`.

**`SessionSubscriptions`, `SessionRepositoryState`, `ThreadSubscriptionsState` and `useSessionSubscriptions`** are removed from `@mastra/playground-ui`. Read them with `useSessionSubscriptions` from `@mastra/react/hooks/factory` (types `SessionSubscriptionsRead`, `SessionRepositoryRead`, `ThreadSubscriptions`) and pass the values on.

**`CardPanelOverview`**

`boardsFailed`, `repositoryFailed` and `pullRequestsFailed` are removed. It takes the card's body as `description`, the related cards' live sessions as `liveSessions`, and the errors as `pullRequestsError` and `boardsError`.

Before:

```tsx
<CardPanelOverview
  item={item}
  sessionItems={items}
  boards={boards}
  boardsFailed={boardsFailed}
  repository={repository}
  repositoryFailed={repositoryFailed}
  subscriptions={subscriptions}
  pullRequestsFailed={pullRequestsFailed}
  workspace={workspace}
/>
```

After:

```tsx
<CardPanelOverview
  item={item}
  sessionItems={items}
  boards={boards}
  repository={repository}
  subscriptions={subscriptions}
  description={<CardPanelDescription item={item} source={body} />}
  liveSessions={liveSessions} // the sessions out of relatedSessionIds(item, items) the viewer can still open
  pullRequestsError={pullRequestsFailed ? requests => <CardPanelPullRequestsError {...requests} /> : undefined}
  boardsError={boardsFailed ? <CardPanelBoardsError /> : undefined}
  workspace={workspace}
/>
```

**`CardPanelOverviewSkeleton`**

`workspace` takes the skeleton to draw instead of a boolean.

Before: `<CardPanelOverviewSkeleton workspace />`

After: `<CardPanelOverviewSkeleton workspace={<WorkspaceSectionSkeleton />} />`

**`CardPanelDescription`**

It takes the source's body instead of reading it, so `repository` and `repositoryFailed` are replaced by `source` and `note`. It has `CardPanelDescription.Skeleton` and `CardPanelDescription.Error`.

Before: `<CardPanelDescription item={item} repository={repository} repositoryFailed={failed} />`

After: `query.isLoading ? <CardPanelDescription.Skeleton /> : <CardPanelDescription item={item} source={query.data?.description} note={failed ? <CardPanelDescription.Error /> : undefined} />`

**`RelatedCards`** takes `liveSessions`. `relatedSessionIds(item, sessionItems)` names the sessions to check.

**`CardDescription`**

`loading` and `failed` are removed. Draw `SourceDescriptionLoading` while the body loads, and pass `note={<CardDescriptionError />}` when it couldn't be read.

Before: `<CardDescription source={body} own={own} loading={loading} failed={failed} />`

After: `loading ? <SourceDescriptionLoading /> : <CardDescription source={body} own={own} note={failed ? <CardDescriptionError /> : undefined} />`

**`PanelSubject`**

`loading` is removed. Draw `PanelSubject.Skeleton` (also exported as `PanelSubjectSkeleton`) while the title loads.

Before: `<PanelSubject lead={lead} icon={icon} loading />`

After: `<PanelSubject.Skeleton lead={lead} icon={icon} />`

**`SessionPanelSubject` and `SessionPanelSubjectFallback`**

`SessionPanelSubjectFallback` loses `loading`, and `SessionPanelSubject` no longer draws a skeleton for a loading card. Draw `SessionPanelSubject.Skeleton` instead.

Before: `<SessionPanelSubject lead={lead} fallback={{ title, loading, userThread }} />`

After: `loading ? <SessionPanelSubject.Skeleton lead={lead} userThread={userThread} /> : <SessionPanelSubject lead={lead} fallback={{ title, userThread }} />`

**`SessionPanelOverview`**

It takes the values it showed from the host, and no longer picks its own skeleton.

Before: `<SessionPanelOverview workspace={workspace} />`

After:

```tsx
loading ? (
  <SessionPanelOverview.Skeleton workspace={<WorkspaceSectionSkeleton />} />
) : (
  <SessionPanelOverview
    workspace={workspace}
    repository={session.repository}
    subscriptions={links.subscriptions}
    description={<CardPanelDescription item={item} source={body} />}
    liveSessions={liveSessions}
    cardError={card.failed ? <SessionPanelOverview.CardError /> : undefined}
    pullRequestsError={pullRequestsFailed ? requests => <CardPanelPullRequestsError {...requests} /> : undefined}
    boardsError={card.boardsFailed ? <CardPanelBoardsError /> : undefined}
  />
);
```

**`CardDraftOverview`**

`boards` and `repository` no longer take an `Error`. It takes `description` and `boardsError`.

Before: `<CardDraftOverview item={item} boards={catalog.data ?? catalog.error} repository={failure ?? repository} />`

After: `<CardDraftOverview item={item} boards={catalog.data} repository={repository} description={<CardPanelDescription item={item} source={body} />} boardsError={catalog.error ? <CardPanelBoardsError /> : undefined} />`

**New:** `CardControls`, `CardControlsData` and `CardControlsActions`, the parts `CardPanelPullRequestsError`, `CardPanelBoardsError`, `SessionPanelCardError`, `CardDescriptionError` and `PanelSubjectSkeleton`, the types `CardSessionFrameProps`, `CardDescriptionRepository`, `CardDraftBoards`, `CardPanelOverviewProps`, `SessionPanelOverviewProps`, `CardPanelPullRequests` and `CardPanelPullRequestsErrorSlot`, and `relatedSessionIds`.
