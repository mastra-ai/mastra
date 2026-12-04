import { LINK_LINE, Port } from '../flow-links';
import { BOARD_HEADER } from './board-header';
import { INTAKE_CARD } from './intake-entry';
import { CARD_SIDE, RULES_SIDE, SESSION_SIDE } from './phase-flow';
import { PHASE_CARD } from './phase-node';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';
import { IconArrowInbox } from '@/ds/icons/central/IconArrowInbox';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/utils/cn';
const PHASES = 3;

/** The board's name and description while the board loads, where the header will stand. */
export function BoardHeaderSkeleton() {
  return (
    <div aria-hidden className={BOARD_HEADER}>
      <SkeletonText line="text-display" className="h-5 w-40" />
      <SkeletonText line="text-body" className="w-72 max-w-full" />
    </div>
  );
}

/**
 * The flow while the board loads, at the loaded flow's sizes: the intake card; the first phase with a rule into it,
 * its trigger label and the intake line plugged into it down the left gutter; then phase cards as tall as a working
 * phase draws (its work rows and its moves), joined by their links.
 */
export function PhaseFlowSkeleton() {
  return (
    <div role="status" aria-label="Loading board" className="flex flex-col">
      <div aria-hidden className={cn(raisedSurfaceStyle, INTAKE_CARD)}>
        <div className="flex min-h-5.5 items-center gap-2">
          <IconArrowInbox className="size-icon-sm shrink-0 text-muted-foreground" />
          <SkeletonText line="text-card-title-strong" className="w-44" />
        </div>
        <span className="pl-6">
          <SkeletonText line="text-caption" className="w-56 max-w-full" />
        </span>
      </div>
      <ol aria-hidden className="flex flex-col">
        {Array.from({ length: PHASES }, (_, index) => (
          <li key={index} className="flex flex-col">
            {index > 0 && (
              <div className="flex h-8 gap-4">
                <span className={cn(RULES_SIDE, 'max-sm:order-last max-sm:w-auto')} />
                <span className={CARD_SIDE}>
                  <span className={LINK_LINE} />
                </span>
                <span className={SESSION_SIDE} />
              </div>
            )}
            <div className="flex gap-4 max-sm:flex-col max-sm:gap-2">
              {index === 0 ? <FirstRulesSkeleton /> : <span className={cn(RULES_SIDE, 'max-sm:hidden')} />}
              <div className="flex flex-col items-center max-sm:items-stretch">
                <PhaseCardSkeleton />
                {index < PHASES - 1 && (
                  <span className="flex flex-1 justify-center self-stretch">
                    <span className={LINK_LINE} />
                  </span>
                )}
              </div>
              <span className={SESSION_SIDE} />
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** A phase card as a working phase draws it: name, two work rows, and its moves under a rule. */
function PhaseCardSkeleton() {
  return (
    <div className={cn(raisedSurfaceStyle, PHASE_CARD)}>
      <div className="flex min-h-5.5 items-center gap-2">
        <Skeleton className="size-4 shrink-0 rounded-full" />
        <SkeletonText line="text-card-title-strong" className="w-24" />
      </div>
      {['w-32', 'w-40'].map(width => (
        <div key={width} className="flex items-center gap-1.5">
          <Skeleton className="size-icon-xs shrink-0 rounded-full" />
          <SkeletonText line="text-body-sm" className={width} />
        </div>
      ))}
      <div className="flex gap-2 border-t border-border pt-2.5">
        <Skeleton className="mt-1.25 size-icon-xs shrink-0 rounded-full" />
        <div className="flex gap-1.5">
          <Skeleton className="h-6 w-20 rounded-lg" />
          <Skeleton className="h-6 w-16 rounded-lg" />
        </div>
      </div>
    </div>
  );
}

/**
 * The rules into the first phase: one trigger with its label and a rule, the intake line coming down the gutter from
 * the intake card's port and turning into the trigger, as the loaded bus draws it. A phone stacks the rules above the
 * card with no line, so it shows none.
 */
function FirstRulesSkeleton() {
  return (
    <div className={cn(RULES_SIDE, 'relative flex flex-col items-end gap-1.5 pt-2 pl-7 max-sm:hidden')}>
      {/* From the intake card's port (2rem above, at 1.25rem in) down to the middle of the trigger's row. */}
      <span className={cn(LINK_LINE, 'absolute -top-8 left-5 h-13.25')} />
      <div className="flex w-full items-center justify-end gap-x-2.5">
        <span className="relative -mr-1 flex min-w-2.5 flex-1 items-center justify-end">
          <span className="absolute right-0 -left-2 h-px bg-canvas-link" />
          <Port />
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          <Skeleton className="size-icon-xs rounded-full" />
          <SkeletonText line="text-caption" className="h-3 w-20" />
        </span>
        <Skeleton className="h-6.5 w-32 rounded-full" />
      </div>
    </div>
  );
}
