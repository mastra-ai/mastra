import * as React from 'react';
import { ProgressStatus } from '@/ds/components/ProgressStatus';
import { Txt } from '@/ds/components/Txt';
import { IconCircleBanSign } from '@/ds/icons/central/IconCircleBanSign';
import { IconCircleX } from '@/ds/icons/central/IconCircleX';
import { textStyle } from '@/ds/primitives/text';
import { cn } from '@/lib/utils';

type EmptyStateTone = 'default' | 'error';

const defaultIconByTone: Record<EmptyStateTone, React.ReactNode> = {
  default: <IconCircleBanSign />,
  error: <IconCircleX />,
};

const iconColorByTone: Record<EmptyStateTone, string> = {
  default: 'text-muted-foreground',
  error: 'text-destructive-foreground',
};

export type EmptyStateProps = {
  /** Defaults to the tone's icon. A bare icon renders at 20px; pass `<EmptyStateIllustration />` for artwork. Pass `null` to render no icon. */
  iconSlot?: React.ReactNode;
  titleSlot: React.ReactNode;
  descriptionSlot?: React.ReactNode;
  actionSlot?: React.ReactNode;
  statusSlot?: React.ReactNode;
  /**
   * A setup is running: the controls (`actionSlot` and `statusSlot`) fade out together and one status line takes their
   * place, rolling through these steps ("Creating storage…") with a spinner, a blur and a shimmer. Several steps are
   * shown one after another; one step rolls whenever it changes, so real progress can drive it. The area keeps its
   * height, so nothing around it moves. Keep the same `EmptyState` mounted while this turns on, so the controls fade.
   */
  progress?: string | readonly string[];
  className?: string;
  as?: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
  /** Colors the icon or illustration; an icon with its own text color keeps it. */
  tone?: EmptyStateTone;
  /**
   * `inline` (default) renders the block in place.
   * `fill` centers it in the full height of its parent — the parent must have a definite height.
   */
  variant?: 'inline' | 'fill';
  layout?: 'stacked' | 'split';
  /** Draws a dashed frame around the block, for an empty list: it marks the spot its first item will take. */
  framed?: boolean;
};

export function EmptyState({
  tone = 'default',
  iconSlot = defaultIconByTone[tone],
  titleSlot,
  descriptionSlot,
  actionSlot,
  statusSlot,
  progress,
  className,
  as: HeadingTag = 'h3',
  variant = 'inline',
  layout = 'stacked',
  framed = false,
}: EmptyStateProps) {
  const split = layout === 'split';
  const text = (
    <>
      <HeadingTag className={cn('text-foreground', split ? 'text-heading' : 'text-subheading')}>{titleSlot}</HeadingTag>
      {descriptionSlot && (
        // 4px under the title, like every title over its description (`titleGap`).
        <Txt variant={split ? 'body' : 'caption'} tone="muted" className="mt-1 max-w-md wrap-anywhere">
          {descriptionSlot}
        </Txt>
      )}
      {(actionSlot || statusSlot || progress) && (
        <EmptyStateControls
          split={split}
          progress={progress}
          hasAction={Boolean(actionSlot)}
          hasStatus={Boolean(statusSlot)}
        >
          {actionSlot && <div className="max-w-full">{actionSlot}</div>}
          {statusSlot && (
            // A div, not a paragraph: the status is often a Spinner or a loader beside its text.
            <div
              className={cn(
                textStyle({ variant: 'caption', tone: 'muted' }),
                'mt-2 flex max-w-full items-center gap-2',
              )}
            >
              {statusSlot}
            </div>
          )}
        </EmptyStateControls>
      )}
    </>
  );

  const content = (
    <div
      data-slot="empty-state"
      data-tone={tone}
      data-layout={layout}
      className={cn(
        'group/empty-state flex max-w-full px-4 py-6',
        split ? '@container w-full justify-center' : 'flex-col items-center justify-center text-center',
        'transition-opacity duration-normal ease-out-custom',
        framed && 'rounded-xl border border-dashed border-border-strong',
        className,
      )}
    >
      {split ? (
        <div className="flex flex-col-reverse items-center gap-6 text-center @2xl:flex-row @2xl:gap-12 @2xl:text-left">
          <div className="flex w-80 max-w-full flex-col items-center @2xl:items-start">{text}</div>
          {iconSlot && (
            <div
              data-slot="empty-state-art-slot"
              className={cn(
                'flex h-60 w-52 max-w-full shrink-0 items-center justify-center [&_svg]:max-h-full [&_svg]:max-w-full',
                iconColorByTone[tone],
              )}
            >
              {iconSlot}
            </div>
          )}
        </div>
      ) : (
        <>
          {iconSlot && (
            <div className={cn('mb-3 max-w-full [&>svg]:size-icon-lg', iconColorByTone[tone])}>{iconSlot}</div>
          )}
          {text}
        </>
      )}
    </div>
  );

  if (variant === 'fill') {
    return (
      <div data-slot="empty-state-fill" className="flex h-full items-center-safe justify-center-safe">
        {content}
      </div>
    );
  }

  return content;
}

/**
 * The controls and, while a setup runs, the status line that replaces them. Both share one grid cell, so the area
 * keeps the controls' height, however short they are. The cell is as wide as the text column, whatever the step says,
 * so a long step fades at its edge instead of moving anything.
 */
function EmptyStateControls({
  split,
  progress,
  hasAction,
  hasStatus,
  children,
}: {
  split: boolean;
  progress?: string | readonly string[];
  hasAction: boolean;
  hasStatus: boolean;
  children: React.ReactNode;
}) {
  // An empty list says nothing, so the controls stay.
  const running = progress !== undefined && progress.length > 0;
  return (
    <div
      data-slot="empty-state-controls"
      className={cn(
        'grid w-full grid-cols-[minmax(0,1fr)] justify-items-center',
        split && '@2xl:justify-items-start',
        // A note on its own sits right under the text, with only its own gap.
        (hasAction || !hasStatus) && (split ? 'mt-6' : 'mt-4'),
      )}
    >
      <div
        inert={running}
        aria-hidden={running || undefined}
        className={cn(
          'col-start-1 row-start-1 flex max-w-full flex-col items-center transition-[opacity,filter] duration-normal ease-out-custom',
          split && '@2xl:items-start',
          running && 'opacity-0 blur-[2px] motion-reduce:blur-none',
        )}
      >
        {children}
      </div>
      {running && (
        <ProgressStatus
          messages={progress}
          className={cn(
            'col-start-1 row-start-1 w-full justify-center self-start justify-self-stretch',
            // Adds no height of its own, so controls shorter than this line don't make the area grow.
            (hasAction || hasStatus) && '-mb-control-md',
            split && '@2xl:justify-start',
          )}
        />
      )}
    </div>
  );
}
