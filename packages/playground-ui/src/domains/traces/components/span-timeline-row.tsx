import type { ReactNode } from 'react';
import { useEffect, useRef } from 'react';
import { splitSpanName, TIMELINE_TICKS, TIMELINE_TRACK_PADDING } from '../utils/span-timeline';
import { getSpanTimingLayout } from '../utils/span-timing';
import { SpanRowTrailing } from './span-row-trailing';
import type { SpanRowContext } from './span-rows';
import { SpanTimingHoverCard } from './span-timing-hover-card';
import { SPAN_TREE_INDENT, SPAN_TREE_LINE, SPAN_TREE_PAD_Y, SpanTreeRail } from './span-tree-rail';
import { SpanTypeBadge } from './span-type-badge';
import { Badge } from '@/ds/components/Badge';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { HoverCard, HoverCardTrigger } from '@/ds/components/HoverCard';
import { SegmentedName } from '@/ds/components/SegmentedName';
import { Txt } from '@/ds/components/Txt/Txt';
import { controlIconOnly, controlIconState } from '@/ds/primitives/control-icon';
import { focusRing, focusRingInset } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';
import { formatDuration } from '@/utils/duration';

/** Vertical gridline per tick; runs 1px past the row to bridge the gap to the next one. */
export function TimelineGridlines() {
  return TIMELINE_TICKS.map(tick => (
    <span
      key={tick}
      aria-hidden
      className="absolute top-0 -bottom-px w-px bg-border"
      style={{ left: `${tick * 100}%` }}
    />
  ));
}

export type SpanTimelineRowProps = {
  ctx: SpanRowContext;
  /** Cell rendered after the bar, in the timeline's trailing column. Part of the row: hover, selection and click cover it. */
  trailing?: ReactNode;
};

/**
 * One row of `TraceSpanTimeline`: the span tree's name cell on a single line, then a bar on the
 * shared trace time axis with the duration printed right after it, then the optional trailing cell.
 * The row spans every grid column (subgrid) so hover and selection cover the whole row together.
 */
export function SpanTimelineRow({ ctx, trailing }: SpanTimelineRowProps) {
  const {
    span,
    spanUI,
    isRootSpan,
    isLastChild,
    guides,
    isExpanded,
    isSelected,
    isFaded,
    isRevealed,
    overallLatency,
    overallStartTime,
    onSpanClick,
    expansion,
  } = ctx;
  const rowRef = useRef<HTMLDivElement>(null);
  const shouldScrollIntoView = isSelected || isRevealed;

  // Nested rows mount late, once expansion opens, so scroll on mount as well as on change.
  useEffect(() => {
    if (!shouldScrollIntoView) return;
    // A highlighted span is centered so it never sits at the panel's edge; a clicked one only moves if hidden.
    rowRef.current?.scrollIntoView({ block: isRevealed ? 'center' : 'nearest', behavior: 'smooth' });
  }, [shouldScrollIntoView, isRevealed]);

  const { startShiftMs, leftPercent, widthPercent } = getSpanTimingLayout(span, overallLatency, overallStartTime);
  const toggleLabel = isExpanded
    ? `Collapse children (${expansion.numOfChildren})`
    : `Expand children (${expansion.numOfChildren})`;
  const depth = isRootSpan ? 0 : guides.length + 1;
  const [kind, value] = splitSpanName(span.name);
  const color = spanUI?.color;

  return (
    <div
      ref={rowRef}
      aria-label={`View details for span ${span.name}`}
      aria-selected={isSelected}
      // The whole row selects the span; the name button is the keyboard target and its click bubbles here.
      onClick={() => onSpanClick?.(span.id)}
      className={cn(
        'col-span-full grid cursor-pointer grid-cols-subgrid items-stretch rounded-md hover:bg-fill-subtle',
        {
          'opacity-40 dark:opacity-30 [&:hover]:opacity-70 dark:[&:hover]:opacity-60': isFaded,
          'bg-fill-hover': isSelected,
        },
      )}
    >
      <div className="relative flex min-w-0 items-stretch pl-1">
        <SpanTreeRail
          depth={depth}
          guides={guides}
          isLastChild={isLastChild}
          hasStem={expansion.hasChildren && isExpanded}
        />

        <div
          className="flex min-w-0 flex-1 items-center"
          style={{ paddingLeft: depth * SPAN_TREE_INDENT, paddingBlock: SPAN_TREE_PAD_Y }}
        >
          <span
            className="flex shrink-0 items-center justify-center"
            style={{ width: SPAN_TREE_INDENT, height: SPAN_TREE_LINE }}
          >
            <SpanTypeBadge type={span.type} spanUI={spanUI} />
          </span>

          <button
            type="button"
            className={cn(
              'flex min-w-0 flex-1 cursor-pointer rounded-md px-2 text-left text-foreground',
              focusRingInset,
            )}
          >
            <Txt
              as="span"
              variant="label"
              truncate
              data-highlight={span.matchedInPayloadOnly ? undefined : ''}
              data-highlight-indirect={span.matchedInPayloadOnly ? '' : undefined}
              title={span.matchedInPayloadOnly ? 'Matches your search in this span’s details' : undefined}
              className="min-w-0"
            >
              {kind ? <SegmentedName parts={[kind, value]} /> : span.name}
            </Txt>
          </button>

          {span.signalLabel && (
            <Badge size="xs" title={span.signalLabel} className="mr-1 max-w-1/2 min-w-0 shrink">
              <span className="truncate">{span.signalLabel}</span>
            </Badge>
          )}
        </div>

        {/* Slot is always present so names stay aligned whether or not the span has children. */}
        <div className="flex w-8 shrink-0 items-center justify-center pr-1">
          {expansion.hasChildren && (
            <button
              type="button"
              onClick={e => {
                e.stopPropagation();
                expansion.toggleChildren();
              }}
              aria-label={toggleLabel}
              aria-expanded={isExpanded}
              className={cn(
                'flex size-5 cursor-pointer items-center justify-center rounded-md hover:bg-fill [&>svg]:size-icon-md',
                // The chevron is the toggle's label: muted at rest, full ink on hover, as the design system's controls do.
                controlIconState,
                controlIconOnly,
                focusRing,
              )}
            >
              <DisclosureChevron direction="right" />
            </button>
          )}
        </div>
      </div>

      <HoverCard>
        <HoverCardTrigger
          render={<div className={cn('flex cursor-help', TIMELINE_TRACK_PADDING)} />}
          className="min-w-0"
        >
          <div className="relative flex-1">
            <TimelineGridlines />
            <div
              data-testid="span-timeline-bar"
              className="absolute top-1/2 h-3 -translate-y-1/2 rounded-sm"
              style={{
                left: `${leftPercent}%`,
                width: widthPercent ? `${widthPercent}%` : '2px',
                backgroundColor: `color-mix(in oklab, ${color} 40%, transparent)`,
                boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${color} 70%, transparent)`,
              }}
            />
            <Txt
              as="span"
              variant="body-sm"
              tone="muted"
              wrap="nowrap"
              numeric
              className="absolute top-1/2 ml-1.5 -translate-y-1/2"
              style={{ left: `${leftPercent + widthPercent}%` }}
            >
              {formatDuration(span.latency)}
            </Txt>
          </div>
        </HoverCardTrigger>
        <SpanTimingHoverCard span={span} startShiftMs={startShiftMs} />
      </HoverCard>

      {trailing !== undefined && <SpanRowTrailing>{trailing}</SpanRowTrailing>}
    </div>
  );
}
