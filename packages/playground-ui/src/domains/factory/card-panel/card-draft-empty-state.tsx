import type { WorkItem } from '@internal/factory-contract';
import type { InstalledBoardInfo } from '@mastra/client-js';
import { useState } from 'react';
import type { ReactNode } from 'react';

import { cardControls, currentItemStage, useCardMoves } from '../index';
import { emptyThreadClass } from '../session/empty-thread-state';
import type { CardControls } from './card-controls';
import { Button } from '@/ds/components/Button';
import { Logo } from '@/ds/components/Logo';
import { Notice } from '@/ds/components/Notice';
import { toast } from '@/ds/components/Toaster';
import { Txt } from '@/ds/components/Txt';

/** What a card's draft shows before its first message: the card and the moves it can make. */
export function CardDraftEmptyState({
  item,
  board,
  controls,
  notices,
}: {
  item: WorkItem;
  board: InstalledBoardInfo | undefined;
  /** Who holds the card, and the moves and decisions the host sends: `useCardControls` from `@mastra/react`. */
  controls: CardControls | undefined;
  /** Host warnings drawn above the actions, e.g. a missing repository. */
  notices?: ReactNode;
}) {
  return (
    <section className={emptyThreadClass} aria-labelledby="card-draft-title">
      <Logo size="md" aria-label="Mastra Code" />
      <Txt as="h2" variant="title" tone="ink" id="card-draft-title" wrap="balance" className="mt-6 max-w-2xl">
        {item.title}
      </Txt>
      <Txt variant="body-sm" tone="muted" wrap="pretty" className="mt-2 max-w-lg">
        No session yet. Your first message starts one.
      </Txt>
      <div className="mt-6 flex w-full max-w-2xl flex-col items-center gap-3">
        {notices}
        {board && controls && <CardDraftActions item={item} board={board} controls={controls} />}
      </div>
    </section>
  );
}

export function CardDraftActions({
  item,
  board,
  controls: { data, actions },
}: {
  item: WorkItem;
  board: InstalledBoardInfo;
  controls: CardControls;
}) {
  // A decision's failure shows above the actions until the next one.
  const [decisionError, setDecisionError] = useState<Error>();
  const [approvingId, setApprovingId] = useState<string>();
  const [retryingId, setRetryingId] = useState<string>();
  const decide =
    (action: (decisionId: string) => Promise<unknown>, setPending: (decisionId: string | undefined) => void) =>
    (decisionId: string) => {
      setDecisionError(undefined);
      setPending(decisionId);
      action(decisionId)
        .catch(error => setDecisionError(error instanceof Error ? error : new Error(String(error))))
        .finally(() => setPending(undefined));
    };
  const items = useCardMoves({
    boards: data.boards,
    kind: board.id,
    items: [item],
    transition: actions.transition,
    onFailure: message => toast.error(message),
  });
  const { actions: cardActions } = cardControls({
    item,
    definition: board,
    columnStage: currentItemStage(item, board) ?? board.initialPhase,
    evaluatingStage: data.evaluatingStages.get(item.id),
    transitionReason: items.transitionReasons[item.id],
    decision: data.decisions.effectByItem.get(item.id),
    queuePosition: data.runQueue?.queued.find(run => run.workItem?.id === item.id)?.position,
    proposal: data.decisions.proposalByItem.get(item.id),
    approvingDecisionId: approvingId,
    retryingDecisionId: retryingId,
    onApproveProposal: decide(actions.approveDecision, setApprovingId),
    onRetryDecision: decide(actions.retryDecision, setRetryingId),
    onMove: stage => items.move(item.id, stage),
  });

  return (
    <>
      {decisionError && <Notice variant="destructive">{decisionError.message}</Notice>}
      {cardActions.length > 0 && (
        <div role="group" aria-label="Suggested actions" className="flex flex-wrap justify-center gap-2">
          {cardActions.map((action, index) => (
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
