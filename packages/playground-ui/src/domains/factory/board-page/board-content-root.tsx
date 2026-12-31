import { BUSY_CARD_MOVE_REFUSAL } from '@internal/factory-contract';
import type { IconAppearance } from '@internal/icons';
import type { WorkItem } from '@mastra/client-js';
import { useMemo, useState } from 'react';
import type { DragPayload } from '../board';
import {
  BoardItemsSkeleton,
  BoardStageCards,
  LoadMoreSentinel,
  VirtualBoardItems,
  InlineWorkItemComposer,
} from '../board';
import { SKELETON_STAGE_COUNTS, stageCounts } from '../board/board-stage-counts';
import { BoardStagesFrame } from '../board/board-stages-frame';
import { BoardEmptyStateActions, boardLoop, canMoveTo, relatedWorkItemIndex, WorkItemCard } from '../index';

import { BoardContentToolbar } from './board-content-toolbar';
import type { BoardContentActions, BoardContentProps, BoardContentSkeletonProps } from './board-content-types';
import { boardFiltersActive } from './board-filters';
import { shownBoardPhases } from './board-phases';
import type { ShownPhase } from './board-phases';
import { useBoardComposer } from './use-board-composer';
import { useBoardDeepLink } from './use-board-deep-link';
import { useCardMoves } from './use-card-moves';
import { useCollapsedStages } from './use-collapsed-stages';
import { usePendingDecisions } from './use-pending-decisions';
import { usePhaseSetups } from './use-phase-setups';

import { Notice } from '@/ds/components/Notice';
import { toast } from '@/ds/components/Toaster';

const NO_PHASE: ShownPhase = { cards: [], total: 0, listed: 0, listedAll: true };
const NO_CARDS: readonly WorkItem[] = [];
const NO_PHASES: ReadonlyMap<string, ShownPhase> = new Map();
// The skeleton shows no card and no composer, so nothing can call these.
const loading = () => Promise.reject(new Error('The board is still loading'));
const SKELETON_ACTIONS: BoardContentActions = {
  createItem: loading,
  updateItem: loading,
  transition: loading,
  removeItem: loading,
  approveDecision: loading,
  dismissDecision: loading,
  retryDecision: loading,
  loadMore: loading,
};

// One item can sit in several stages; each copy is its own card.
const workItemCardKey = (stageId: string, itemId: string) => `${stageId}/${itemId}`;

/**
 * A board's phases with their cards, its toolbar, and the moves and runs a person starts on them.
 * `BoardContent.Skeleton` is this same component given no cards yet, so when they land the toolbar, a menu
 * open in it and a hovered phase stay as they were.
 */
export function BoardContentRoot(props: BoardContentProps | BoardContentSkeletonProps) {
  const { factoryProjectId, definition, request, host, phaseSetup } = props;
  const loaded = 'actions' in props ? props : undefined;
  const content = loaded?.data;
  const actions = loaded?.actions ?? SKELETON_ACTIONS;
  const { repository, intake } = host;
  const { view: boardView, targetItemId } = request;
  const { runQueue, activity } = props.data;
  const { setupFor, hoverCard } = usePhaseSetups(definition, props.data, phaseSetup);
  const kind = definition.id;
  // A board with a pull request loop runs Factory's automation; the default board keeps its own column icons.
  const loop = boardLoop(definition);
  const runsLoop = loop !== undefined;
  // A board that reviews pull requests but builds nothing (the retired Review board a project still
  // uses) takes no new cards: its cards come from pull requests.
  const pullRequestsOnly = loop?.pullRequestReview !== undefined && loop.build === undefined;
  const stages = definition.phases.map(phase => ({ ...phase, label: phase.title }));
  const { filters, layout } = boardView;
  const snapshot = content?.snapshot;
  const cards = snapshot?.workItems ?? NO_CARDS;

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
  // Each decision's marker is its own: one settling leaves the others shown.
  const approving = usePendingDecisions();
  const retrying = usePendingDecisions();
  const approve = (decisionId: string) =>
    void approving.run(decisionId, () => tracked(actions.approveDecision)(decisionId)).catch(() => {});
  const dismiss = (decisionId: string) => void tracked(actions.dismissDecision)(decisionId).catch(() => {});
  const retry = (decisionId: string) =>
    void retrying.run(decisionId, () => tracked(actions.retryDecision)(decisionId)).catch(() => {});

  const items = useCardMoves({
    boards: props.data.boards,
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
  const shownPhases = useMemo(
    () => (snapshot ? shownBoardPhases(snapshot, definition.phases) : NO_PHASES),
    [snapshot, definition.phases],
  );
  const targetStages = targetItemId
    ? stages
        .filter(stage => shownPhases.get(stage.id)?.cards.some(item => item.id === targetItemId))
        .map(stage => stage.id)
    : [];
  const targetListed = targetStages.length > 0;
  const registerDeepLinkedCard = useBoardDeepLink({
    boardKey: `${factoryProjectId}:${kind}`,
    targetItemId,
    targetReady: content !== undefined && (!targetItemId || targetListed),
  });
  const collapsedStages = useCollapsedStages(
    targetItemId && targetListed ? { itemId: targetItemId, stages: targetStages } : undefined,
  );

  const totalTaskCount = snapshot?.matchingTotal ?? 0;
  const unfilteredTaskCount = snapshot?.boardTotal ?? 0;
  const anyFilterActive = boardFiltersActive(filters) || request.phases.q !== '';
  // The phases of the view before a change stay up until the new ones answer: they say nothing of it.
  const filtersExcludeAll =
    content?.snapshotCurrent === true && anyFilterActive && totalTaskCount === 0 && unfilteredTaskCount > 0;
  const intakeSetup = intake.fed ? undefined : intake.unrouted ? 'route' : 'source';

  const { editPhase } = actions;
  const stageViews = stages.map(stage => {
    const shared = {
      stage,
      phase: { kind: stage.kind, icon: stage.icon },
      edits: editPhase && {
        // The rename popover says itself why a name was refused, so only the last action's notice goes.
        onRename: (name: string) => {
          setActionError(undefined);
          return editPhase(stage.id, { name });
        },
        onIconChange: (icon: IconAppearance | null) => void tracked(editPhase)(stage.id, { icon }).catch(() => {}),
      },
      setup: setupFor(stage),
      groupOpen: collapsedStages.isStageOpen(stage.id),
      onGroupOpenChange: (open: boolean) => collapsedStages.setStageOpen(stage.id, open),
    };
    if (!content) {
      return {
        ...shared,
        taskCount: 0,
        collapsed: false,
        cards: <BoardItemsSkeleton label={`Loading ${stage.label} column`} layout={layout} />,
      };
    }
    const { sessions, decisions, attentionReasons } = content;
    const isInitialPhase = stage.id === definition.initialPhase;
    const placeholder = isInitialPhase ? loaded?.intakePlaceholder : undefined;
    const shown = shownPhases.get(stage.id) ?? NO_PHASE;
    const taskCount = shown.total;
    const composerOpen = composer.stage === stage.id;
    // No card is created by hand on the retired Review board: its cards come from pull requests.
    const canCreate = !pullRequestsOnly && stage.kind !== 'terminal' && (composer.stage === undefined || composerOpen);
    const stageIntakeSetup = isInitialPhase ? intakeSetup : undefined;
    const showEmptyStateActions = isInitialPhase && (filtersExcludeAll || canCreate || Boolean(stageIntakeSetup));
    const collapsed = runsLoop && !isInitialPhase && !composerOpen && taskCount === 0;
    return {
      ...shared,
      taskCount,
      collapsed,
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
                interrupted={content.interruptedPhases?.get(item.id) === stage.id}
                layout={layout}
                repository={repository}
                item={item}
                boards={props.data.boards}
                deepLinkRef={registerDeepLinkedCard(item.id)}
                highlighted={targetItemId === item.id}
                columnStage={stage.id}
                relatedItems={relatedItemsFor(item)}
                sessionStatus={sessions.statuses.get(item.id)}
                sessionHolds={sessions.held.has(item.id)}
                ownerCurrent={content.ownersKnown}
                activityPage={activity}
                evaluatingStage={content.evaluatingStages.get(item.id)}
                transitionReason={items.transitionReasons[item.id]}
                decision={decisions.effectByItem.get(item.id)}
                attentionReason={attentionReasons.get(item.id)}
                queuePosition={queuePositions.get(item.id)}
                proposal={decisions.proposalByItem.get(item.id)}
                approvingDecisionId={pendingOf(approving.pending, decisions.proposalByItem.get(item.id))}
                retryingDecisionId={pendingOf(retrying.pending, decisions.effectByItem.get(item.id))}
                onApproveProposal={approve}
                onDismissProposal={dismiss}
                onRetryDecision={retry}
                onMove={(toStage, options) => items.move(item.id, toStage, options)}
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
      <BoardStagesFrame
        layout={layout}
        stages={stageViews}
        onDrop={drop}
        toolbar={<BoardContentToolbar definition={definition} request={request} host={host} data={props.data} />}
        {...(content ? stageCounts(totalTaskCount) : SKELETON_STAGE_COUNTS)}
      />
      {hoverCard}
    </div>
  );
}

/** The card's decision, while an action is on its way for it. */
function pendingOf(pending: ReadonlySet<string>, decision: { id: string } | undefined) {
  return decision && pending.has(decision.id) ? decision.id : undefined;
}
