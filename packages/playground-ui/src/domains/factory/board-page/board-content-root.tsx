import { BUSY_CARD_MOVE_REFUSAL, DEFAULT_BOARD_ID } from '@internal/factory-contract';
import type { IntakeRouteInfo, ProviderPerson, WorkItem } from '@mastra/client-js';
import { useMemo, useState } from 'react';
import {
  BoardPhaseSetup,
  ConfigureBoardButton,
  BoardEmptyStateActions,
  PhaseSetupHoverCard,
  RunQueueIndicator,
  boardLoop,
  canMoveTo,
  phaseArrivals,
  relatedWorkItemIndex,
  WorkItemCard,
} from '..';
import type { DragPayload } from '../board';
import {
  BoardItemsSkeleton,
  BoardStageCards,
  LoadMoreSentinel,
  VirtualBoardItems,
  InlineWorkItemComposer,
  BoardStages,
} from '../board';

import type { BoardContentProps } from './board-content-types';
import { boardFiltersActive } from './board-filters';
import { boardParticipants } from './board-people';
import { shownBoardPhases } from './board-phases';
import type { ShownPhase } from './board-phases';
import { FactoryBoardViewControls } from './board-view-controls';
import { useBoardComposer } from './use-board-composer';
import { useBoardDeepLink } from './use-board-deep-link';
import { useCardMoves } from './use-card-moves';
import { useCollapsedStages } from './use-collapsed-stages';
import { createHoverCardHandle } from '@/ds/components/HoverCard';

import { Notice } from '@/ds/components/Notice';
import { toast } from '@/ds/components/Toaster';

const NO_PEOPLE: readonly ProviderPerson[] = [];
const NO_LABELS: readonly string[] = [];
const NO_ROUTES: readonly IntakeRouteInfo[] = [];
const NO_PHASE: ShownPhase = { cards: [], total: 0, listed: 0, listedAll: true };

// One item can sit in several stages; each copy is its own card.
const workItemCardKey = (stageId: string, itemId: string) => `${stageId}/${itemId}`;

/** A board's phases with their cards, its toolbar, and the moves and runs a person starts on them. */
export function BoardContentRoot({
  factoryProjectId,
  definition,
  request,
  host,
  data,
  actions,
  intakePlaceholder,
  phaseSetup,
}: BoardContentProps) {
  const { repository, intake, viewer } = host;
  const { view: boardView, personId, targetItemId } = request;
  const { snapshot, snapshotCurrent, sessions, decisions, attentionReasons, runQueue, activity } = data;
  const kind = definition.id;
  // A board with a pull request loop runs Factory's automation; the default board keeps its own column icons.
  const loop = boardLoop(definition);
  const runsLoop = loop !== undefined;
  // A board that reviews pull requests but builds nothing (the retired Review board a project still
  // uses) takes no new cards: its cards come from pull requests.
  const pullRequestsOnly = loop?.pullRequestReview !== undefined && loop.build === undefined;
  const reviewsPullRequests = loop?.pullRequestReview !== undefined;
  const stages = definition.phases.map(phase => ({ ...phase, label: phase.title }));
  const currentUserId = viewer?.userId;
  const { filters, layout } = boardView;
  const cards = snapshot.workItems;

  // An action's failure shows above the board until the next one.
  const [actionError, setActionError] = useState<unknown>();
  const tracked =
    <A extends unknown[], R>(action: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> => {
      setActionError(undefined);
      return action(...args).catch(error => {
        setActionError(error);
        throw error;
      });
    };
  const [approvingId, setApprovingId] = useState<string>();
  const [retryingId, setRetryingId] = useState<string>();
  const decide = (
    action: (decisionId: string) => Promise<unknown>,
    setPending?: (decisionId: string | undefined) => void,
  ) => {
    return (decisionId: string) => {
      setPending?.(decisionId);
      tracked(action)(decisionId)
        .catch(() => {})
        .finally(() => setPending?.(undefined));
    };
  };
  const approve = decide(actions.approveDecision, setApprovingId);
  const dismiss = decide(actions.dismissDecision);
  const retry = decide(actions.retryDecision, setRetryingId);

  const items = useCardMoves({
    boards: data.boards,
    kind,
    // A refused move snaps the card back; the toast says why where the person is looking.
    onFailure: message => toast.error(message),
    items: cards,
    transition: tracked(actions.transition),
  });
  const drop = (payload: DragPayload, stage: Parameters<typeof items.handleDrop>[1], cause = 'board_drag') => {
    if (payload.fromStage === stage) return;
    const toPhaseKind = definition.phases.find(phase => phase.id === stage)?.kind;
    if (!canMoveTo(payload.ownerKind, toPhaseKind)) {
      toast.error(BUSY_CARD_MOVE_REFUSAL);
      return;
    }
    items.handleDrop(payload, stage, cause);
  };
  const relatedItemsFor = useMemo(() => relatedWorkItemIndex(cards), [cards]);
  // Keyed by card, not by the card's board decision: the board reads the newest
  // decisions while the queue lists the oldest waiters, so a waiting run can be
  // missing from the board's page. A card's first entry is its next run.
  const queuePositions = useMemo(() => {
    const positions = new Map<string, number>();
    for (const run of runQueue?.queued ?? []) {
      if (run.workItem && !positions.has(run.workItem.id)) positions.set(run.workItem.id, run.position);
    }
    return positions;
  }, [runQueue]);
  // The composer says inline why a card it files was refused.
  const composer = useBoardComposer(definition, actions);
  const participants = boardParticipants({
    people: data.filterOptions?.people ?? NO_PEOPLE,
    activityPage: activity,
    currentUser: viewer,
    personId,
  });
  const availableLabels = data.filterOptions?.labels ?? NO_LABELS;
  const arrivals = useMemo(
    () => phaseArrivals(data.intakeRoutes ?? NO_ROUTES, definition),
    [data.intakeRoutes, definition],
  );
  const shownPhases = useMemo(() => shownBoardPhases(snapshot, definition.phases), [snapshot, definition.phases]);
  const targetStages = targetItemId
    ? stages
        .filter(stage => shownPhases.get(stage.id)?.cards.some(item => item.id === targetItemId))
        .map(stage => stage.id)
    : [];
  const targetListed = targetStages.length > 0;
  const registerDeepLinkedCard = useBoardDeepLink({
    boardKey: `${factoryProjectId}:${kind}`,
    targetItemId,
    targetReady: !targetItemId || targetListed,
  });
  const [phaseCard] = useState(() => createHoverCardHandle<string>());
  const collapsedStages = useCollapsedStages(
    targetItemId && targetListed ? { itemId: targetItemId, stages: targetStages } : undefined,
  );

  const totalTaskCount = snapshot.matchingTotal;
  const unfilteredTaskCount = snapshot.boardTotal;
  const anyFilterActive = boardFiltersActive(filters) || request.phases.q !== '';
  // The phases of the view before a change stay up until the new ones answer: they say nothing of it.
  const filtersExcludeAll = snapshotCurrent && anyFilterActive && totalTaskCount === 0 && unfilteredTaskCount > 0;
  const intakeSetup = intake.fed ? undefined : intake.unrouted ? 'route' : 'source';

  const stageViews = stages.map(stage => {
    const isInitialPhase = stage.id === definition.initialPhase;
    const placeholder = isInitialPhase ? intakePlaceholder : undefined;
    const shown = shownPhases.get(stage.id) ?? NO_PHASE;
    const taskCount = shown.total;
    const composerOpen = composer.stage === stage.id;
    // No card is created by hand on the retired Review board: its cards come from pull requests.
    const canCreate = !pullRequestsOnly && stage.kind !== 'terminal' && (composer.stage === undefined || composerOpen);
    const stageIntakeSetup = isInitialPhase ? intakeSetup : undefined;
    const showEmptyStateActions = isInitialPhase && (filtersExcludeAll || canCreate || Boolean(stageIntakeSetup));
    const collapsed = runsLoop && !isInitialPhase && !composerOpen && taskCount === 0;
    return {
      stage,
      phaseKind: definition.id === DEFAULT_BOARD_ID ? undefined : stage.kind,
      setup: (
        <BoardPhaseSetup
          handle={phaseCard}
          boardId={definition.id}
          phase={stage}
          arriving={arrivals.get(stage.id)?.length ?? 0}
          agents={data.agents}
        />
      ),
      taskCount,
      collapsed,
      groupOpen: collapsedStages.isStageOpen(stage.id),
      onGroupOpenChange: (open: boolean) => collapsedStages.setStageOpen(stage.id, open),
      create: canCreate
        ? {
            expanded: composerOpen,
            triggerRef: composer.registerTrigger(stage.id),
            onOpen: () => {
              collapsedStages.setStageOpen(stage.id, true);
              composer.open(stage.id);
            },
          }
        : undefined,
      cards: (
        <BoardStageCards
          stage={stage}
          isInitialPhase={isInitialPhase}
          layout={layout}
          taskCount={taskCount}
          intakeSetup={intakeSetup}
          placeholder={placeholder}
          filtersExcludeAll={filtersExcludeAll}
          emptyStateActions={
            showEmptyStateActions && (
              <BoardEmptyStateActions
                boardId={definition.id}
                intakeSetup={stageIntakeSetup}
                onCreate={canCreate ? () => composer.open(stage.id) : undefined}
                onClearFilters={filtersExcludeAll ? boardView.clearFilters : undefined}
              />
            )
          }
          composer={
            composerOpen && (
              <InlineWorkItemComposer
                stage={stage.id}
                stageLabel={stage.label}
                onCreate={title => composer.submit(stage.id, title)}
                onClose={() => composer.close(stage.id)}
              />
            )
          }
        >
          <VirtualBoardItems
            items={shown.cards}
            itemKey={item => workItemCardKey(stage.id, item.id)}
            layout={layout}
            pinnedKey={targetItemId && workItemCardKey(stage.id, targetItemId)}
            renderItem={(item: WorkItem) => (
              <WorkItemCard
                layout={layout}
                repository={repository}
                item={item}
                boards={data.boards}
                deepLinkRef={registerDeepLinkedCard(item.id)}
                highlighted={targetItemId === item.id}
                columnStage={stage.id}
                relatedItems={relatedItemsFor(item)}
                sessionStatus={sessions.statuses.get(item.id)}
                sessionHolds={sessions.held.has(item.id)}
                ownerCurrent={data.ownersKnown}
                activityPage={activity}
                evaluatingStage={data.evaluatingStages.get(item.id)}
                transitionReason={items.transitionReasons[item.id]}
                decision={decisions.effectByItem.get(item.id)}
                attentionReason={attentionReasons.get(item.id)}
                queuePosition={queuePositions.get(item.id)}
                proposal={decisions.proposalByItem.get(item.id)}
                approvingDecisionId={approvingId}
                retryingDecisionId={retryingId}
                onApproveProposal={approve}
                onDismissProposal={dismiss}
                onRetryDecision={retry}
                onMove={toStage => items.move(item.id, toStage)}
                onMoveToBoard={(toBoard, toStage) => items.moveToBoard(item.id, toBoard, toStage)}
                onRemove={() => void tracked(actions.removeItem)(item.id).catch(() => {})}
              />
            )}
          />
          <LoadMoreSentinel
            hasNextPage={!shown.listedAll}
            onLoadMore={() => actions.loadMore(stage.id, shown.listed)}
            loaded={shown.listed}
            label="Load more cards"
            loadingIndicator={<BoardItemsSkeleton label="Loading more cards" rows={1} layout={layout} />}
          />
        </BoardStageCards>
      ),
    };
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {actionError !== undefined && (
        <div className="shrink-0 p-4 pb-0">
          <Notice variant="destructive">
            {actionError instanceof Error ? actionError.message : 'Board action failed'}
          </Notice>
        </div>
      )}
      <BoardStages
        layout={layout}
        stages={stageViews}
        totalTaskCount={totalTaskCount}
        onDrop={drop}
        toolbar={
          <FactoryBoardViewControls
            reviewsPullRequests={reviewsPullRequests}
            view={boardView}
            participants={participants}
            availableLabels={availableLabels}
            currentUserId={currentUserId}
            filterSources={host.filterSources}
            aside={
              <div className="flex items-center gap-2">
                {runQueue && <RunQueueIndicator boards={data.boards} queue={runQueue} />}
                <ConfigureBoardButton boardId={definition.id} />
              </div>
            }
          />
        }
      />
      <PhaseSetupHoverCard handle={phaseCard}>
        {payload => {
          const phase = definition.phases.find(candidate => candidate.id === payload);
          return phase ? phaseSetup(phase) : null;
        }}
      </PhaseSetupHoverCard>
    </div>
  );
}
