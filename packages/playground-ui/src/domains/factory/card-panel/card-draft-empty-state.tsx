import type { WorkItem } from '@internal/factory-contract';
import type { InstalledBoardInfo } from '@mastra/client-js';
import {
  useBoardCatalog,
  useBoardDecisions,
  useRunQueue,
  useTransitionWorkItemMutation,
} from '@mastra/react/hooks/factory';
import type { ReactNode } from 'react';

import { cardControls, currentItemStage, useCardMoves } from '..';
import { emptyThreadClass } from '../session/empty-thread-state';
import { Button } from '@/ds/components/Button';
import { Logo } from '@/ds/components/Logo';
import { Notice } from '@/ds/components/Notice';
import { toast } from '@/ds/components/Toaster';
import { Txt } from '@/ds/components/Txt';

const NO_BOARDS: readonly InstalledBoardInfo[] = [];

/** What a card's draft shows before its first message: the card and the moves it can make. */
export function CardDraftEmptyState({
  item,
  board,
  factoryProjectId,
  currentUserId,
  notices,
}: {
  item: WorkItem;
  board: InstalledBoardInfo | undefined;
  factoryProjectId: string;
  currentUserId: string | undefined;
  /** Host warnings drawn above the actions, e.g. a missing repository. */
  notices?: ReactNode;
}) {
  return (
    <section className={emptyThreadClass} aria-labelledby="card-draft-title">
      <Logo size="md" aria-label="Mastra Code" />
      <Txt as="h2" variant="title" tone="ink" id="card-draft-title" className="mt-7 max-w-2xl text-balance">
        {item.title}
      </Txt>
      <Txt variant="body-sm" tone="muted" className="mt-2 max-w-lg text-pretty">
        No session yet. Your first message starts one.
      </Txt>
      <div className="mt-7 flex w-full max-w-2xl flex-col items-center gap-3">
        {notices}
        {board && (
          <CardDraftActions
            item={item}
            board={board}
            factoryProjectId={factoryProjectId}
            currentUserId={currentUserId}
          />
        )}
      </div>
    </section>
  );
}

export function CardDraftActions({
  item,
  board,
  factoryProjectId,
  currentUserId,
}: {
  item: WorkItem;
  board: InstalledBoardInfo;
  factoryProjectId: string;
  currentUserId: string | undefined;
}) {
  const decisions = useBoardDecisions(factoryProjectId);
  const queuePosition = useRunQueue(factoryProjectId).data?.queued.find(run => run.workItem?.id === item.id)?.position;
  const catalog = useBoardCatalog(factoryProjectId);
  const transition = useTransitionWorkItemMutation(factoryProjectId, currentUserId);
  const items = useCardMoves({
    boards: catalog.data ?? NO_BOARDS,
    kind: board.id,
    items: [item],
    transition: transition.mutateAsync,
    onFailure: message => toast.error(message),
  });
  const { actions } = cardControls({
    item,
    definition: board,
    columnStage: currentItemStage(item, board) ?? board.initialPhase,
    evaluatingStage: transition.pendingTransitions.find(pending => pending.itemId === item.id)?.stage,
    transitionReason: items.transitionReasons[item.id],
    decision: decisions.effectByItem.get(item.id),
    queuePosition,
    proposal: decisions.proposalByItem.get(item.id),
    approvingDecisionId: decisions.approvingId,
    retryingDecisionId: decisions.retryingId,
    onApproveProposal: decisions.approve,
    onRetryDecision: decisions.retry,
    onMove: stage => items.move(item.id, stage),
  });

  return (
    <>
      {decisions.error && <Notice variant="destructive">{decisions.error.message}</Notice>}
      {actions.length > 0 && (
        <div role="group" aria-label="Suggested actions" className="flex flex-wrap justify-center gap-2">
          {actions.map((action, index) => (
            <Button
              key={action.label}
              type="button"
              size="md"
              variant={index === 0 && !action.disabled ? 'primary' : 'default'}
              aria-label={action.ariaLabel}
              disabled={action.disabled}
              onClick={() => action.start()}
            >
              {action.label}
            </Button>
          ))}
        </div>
      )}
    </>
  );
}
