import type { ReactNode } from 'react';
import { BoardColumnEmptyState } from './board-column-empty-state';
import type { IntakeSetup } from './board-column-empty-state';

import type { BoardStageId } from './board-icons';
import type { BoardLayout } from './board-layout';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';

export function BoardStageCards({
  stage,
  isInitialPhase,
  layout,
  taskCount,
  intakeSetup,
  placeholder,
  filtersExcludeAll,
  composer,
  emptyStateActions,
  children,
}: {
  stage: { id: BoardStageId; label: string };
  isInitialPhase: boolean;
  layout: BoardLayout;
  taskCount: number;
  intakeSetup?: IntakeSetup;
  /**
   * Shown under the cards, and in place of the empty state, when the host cannot tell yet what files cards
   * here: the intake setup still loading (a skeleton), or failed to load (`BoardStageCardsError`).
   */
  placeholder?: ReactNode;
  filtersExcludeAll: boolean;
  composer?: ReactNode;
  emptyStateActions?: ReactNode;
  children: ReactNode;
}) {
  const showEmptyState = !placeholder && !composer && taskCount === 0;
  return (
    <>
      {composer}
      {children}
      {placeholder}
      {showEmptyState && (
        <BoardColumnEmptyState
          stage={stage}
          isInitialPhase={isInitialPhase}
          intakeSetup={intakeSetup}
          filtersExcludeAll={filtersExcludeAll}
          layout={layout}
          actionSlot={emptyStateActions}
        />
      )}
    </>
  );
}

/** Why a column cannot tell what files cards onto it, with a way to ask again: a `placeholder` for `BoardStageCards`. */
export function BoardStageCardsError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-2 p-1">
      <Txt as="p" role="alert" variant="meta" className="m-0 text-destructive-foreground">
        {message}
      </Txt>
      <Button size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}
