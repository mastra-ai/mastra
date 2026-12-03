import type { ReactNode } from 'react';
import { BoardItemsSkeleton } from './board-items-skeleton';
import type { BoardLayout } from './board-layout';
import { BoardStagesFrame } from './board-stages-frame';
import type { BoardStageView } from './board-stages-frame';
import { Skeleton } from '@/ds/components/Skeleton';

const noDrop = () => {};

/** The board's phases while their cards load: each one says so in place of its count and its cards. */
export function BoardStagesSkeleton({
  layout,
  stages,
  toolbar,
}: {
  layout: BoardLayout;
  stages: ReadonlyArray<Pick<BoardStageView, 'stage' | 'phaseKind' | 'setup'>>;
  toolbar: ReactNode;
}) {
  return (
    <BoardStagesFrame
      layout={layout}
      toolbar={toolbar}
      onDrop={noDrop}
      stages={stages.map(view => ({
        ...view,
        taskCount: 0,
        collapsed: false,
        groupOpen: true,
        onGroupOpenChange: noDrop,
        cards: <BoardItemsSkeleton label={`Loading ${view.stage.label} column`} layout={layout} />,
      }))}
      badge={() => <Skeleton className="h-6 w-12 shrink-0 rounded-full" />}
      count={() => <Skeleton className="h-4 w-5 rounded-sm" />}
      countLabel={() => undefined}
    />
  );
}
