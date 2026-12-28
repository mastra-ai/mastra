import type { ReactNode } from 'react';
import { useState } from 'react';
import { BoardColumn, BoardColumnHeader } from './board-column';
import type { DragPayload } from './board-drag';
import type { PhaseLook } from './board-icons';
import type { BoardLayout } from './board-layout';
import { BOARD_SCROLL_SURFACE_CLASS } from './board-layout';
import { BoardList, BoardListGroup } from './board-list';
import { BoardScrollContext } from './board-scroll-context';
import { BoardStageCreateButton } from './board-stage-create-button';
import type { BoardStageCreate } from './board-stage-create-button';
import type { PhaseHeadingEdits } from './phase-heading';
import { TooltipProvider } from '@/ds/components/Tooltip';
import { cn } from '@/utils/cn';

export interface BoardStageView {
  stage: { id: string; label: string };
  /** What the phase is drawn from: its stored icon and its kind. */
  phase?: PhaseLook;
  /** Makes the phase's icon and name editable on its header; absent for someone who can't edit the board. */
  edits?: PhaseHeadingEdits;
  /** Who works the phase's cards and how its work ends, when it has an agent or an exit tool. */
  setup?: ReactNode;
  taskCount: number;
  collapsed: boolean;
  groupOpen: boolean;
  onGroupOpenChange: (open: boolean) => void;
  /** Set when the stage takes a new card by hand. */
  create?: BoardStageCreate;
  cards: ReactNode;
}

export interface BoardStagesProps {
  layout: BoardLayout;
  stages: BoardStageView[];
  totalTaskCount: number;
  onDrop: (payload: DragPayload, stage: string) => void;
  toolbar: ReactNode;
}

/** Places the toolbar and each phase's header and cards, by layout; the parts say what each header counts. */
export function BoardStagesFrame({
  layout,
  stages: stageViews,
  onDrop,
  toolbar,
  badge,
  count,
  countLabel,
}: Omit<BoardStagesProps, 'totalTaskCount'> & {
  badge: (view: BoardStageView) => ReactNode;
  count: (view: BoardStageView) => ReactNode;
  countLabel: (view: BoardStageView) => string | undefined;
}) {
  // State, not a ref: groups mount before this ancestor's ref attaches, so they must re-render once it does.
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null);
  const [hoveredStage, setHoveredStage] = useState<string | null>(null);
  return (
    <BoardScrollContext value={scrollElement}>
      <div ref={setScrollElement} className={BOARD_SCROLL_SURFACE_CLASS}>
        <div
          className={cn('flex min-h-full min-w-full flex-col gap-3', layout === 'board' ? 'w-max lg:gap-0' : 'w-full')}
          onPointerOver={event =>
            setHoveredStage(
              event.target instanceof Element
                ? (event.target.closest('[data-board-stage]')?.getAttribute('data-board-stage') ?? null)
                : null,
            )
          }
          onPointerLeave={() => setHoveredStage(null)}
        >
          <div
            className={cn(
              'z-20 flex flex-col gap-3 bg-linear-to-b from-background via-background to-transparent max-lg:contents lg:sticky lg:top-0',
              layout === 'board' ? 'via-[calc(100%-0.5rem)] pb-2' : 'via-[calc(100%-1rem)] pb-4',
            )}
          >
            <div className="sticky left-0 flex w-[100cqw] px-4 pt-4">{toolbar}</div>
            {layout === 'board' && (
              <div className="sticky top-0 z-20 flex items-start gap-2 from-background via-background via-[calc(100%-0.75rem)] to-transparent px-4 max-lg:bg-linear-to-b max-lg:pb-3 lg:gap-3">
                {stageViews.map(stageView => (
                  <BoardColumnHeader
                    key={stageView.stage.id}
                    phase={stageView.phase}
                    stage={stageView.stage.id}
                    label={stageView.stage.label}
                    edits={stageView.edits}
                    taskCount={stageView.taskCount}
                    badge={badge(stageView)}
                    collapsed={stageView.collapsed}
                    hovered={hoveredStage === stageView.stage.id}
                    headerAction={
                      stageView.collapsed &&
                      stageView.create && (
                        <BoardStageCreateButton stage={stageView.stage} shape="column" {...stageView.create} />
                      )
                    }
                    headerExtras={stageView.setup}
                  />
                ))}
              </div>
            )}
          </div>
          <TooltipProvider delay={400}>
            {layout === 'board' ? (
              <div
                role="group"
                aria-label="Board columns"
                className="flex flex-1 items-stretch gap-2 px-4 pb-4 lg:gap-3"
              >
                {stageViews.map(stageView => (
                  <BoardColumn
                    key={stageView.stage.id}
                    stage={stageView.stage.id}
                    label={stageView.stage.label}
                    collapsed={stageView.collapsed}
                    hovered={hoveredStage === stageView.stage.id}
                    action={
                      stageView.create && (
                        <BoardStageCreateButton stage={stageView.stage} shape="row" {...stageView.create} />
                      )
                    }
                    onDrop={onDrop}
                  >
                    {stageView.cards}
                  </BoardColumn>
                ))}
              </div>
            ) : (
              <div className="flex flex-1 flex-col px-4 pb-4">
                <BoardList>
                  {stageViews.map(stageView => (
                    <BoardListGroup
                      key={stageView.stage.id}
                      stage={stageView.stage.id}
                      label={stageView.stage.label}
                      phase={stageView.phase}
                      edits={stageView.edits}
                      count={count(stageView)}
                      countLabel={countLabel(stageView)}
                      open={stageView.groupOpen}
                      onOpenChange={stageView.onGroupOpenChange}
                      action={
                        stageView.create && (
                          <BoardStageCreateButton stage={stageView.stage} shape="icon" {...stageView.create} />
                        )
                      }
                      extras={stageView.setup}
                      onDrop={onDrop}
                    >
                      {stageView.cards}
                    </BoardListGroup>
                  ))}
                </BoardList>
              </div>
            )}
          </TooltipProvider>
        </div>
      </div>
    </BoardScrollContext>
  );
}
