import type { ReactNode } from 'react';
import { useEffect, useRef } from 'react';
import type { UISpan, UISpanStyle } from '../types';
import { splitSpanName } from '../utils/span-timeline';
import { SpanRowTrailing } from './span-row-trailing';
import { SPAN_TREE_INDENT, SPAN_TREE_LINE, SPAN_TREE_META_GAP, SPAN_TREE_PAD_Y, SpanTreeRail } from './span-tree-rail';
import { SpanTypeBadge } from './span-type-badge';
import { Badge } from '@/ds/components/Badge';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { SegmentedName } from '@/ds/components/SegmentedName';
import { Txt } from '@/ds/components/Txt';
import { controlIconOnly, controlIconState } from '@/ds/primitives/control-icon';
import { focusRing, focusRingInset } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

type TimelineNameColProps = {
  span: UISpan;
  spanUI?: UISpanStyle | null;
  isFaded?: boolean;
  onSpanClick?: (id: string) => void;
  selectedSpanId?: string;
  revealSpanId?: string;
  isLastChild?: boolean;
  guides?: boolean[];
  hasChildren?: boolean;
  numOfChildren?: number;
  isRootSpan?: boolean;
  isExpanded?: boolean;
  toggleChildren?: () => void;
  /** Secondary line rendered under the span name (duration, ...). */
  meta?: ReactNode;
  /**
   * End-of-row cell (timing bar, ...). When set (even to `null`), the row spans two columns of
   * its grid parent (subgrid) so hover, selection and click cover the trailing cell too.
   */
  trailing?: ReactNode;
};

export function TimelineNameCol({
  span,
  spanUI,
  isFaded,
  onSpanClick,
  selectedSpanId,
  revealSpanId,
  isLastChild,
  guides,
  hasChildren,
  numOfChildren = 0,
  isRootSpan,
  isExpanded,
  toggleChildren,
  meta,
  trailing,
}: TimelineNameColProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const isSelected = selectedSpanId === span.id;
  const isRevealed = revealSpanId === span.id;
  const shouldScrollIntoView = isSelected || isRevealed;

  // Nested rows mount late, once expansion opens their ancestors; the effect runs on that
  // mount as well as when the row becomes the selected / revealed one.
  useEffect(() => {
    if (shouldScrollIntoView)
      rowRef.current?.scrollIntoView({ block: isRevealed ? 'center' : 'nearest', behavior: 'smooth' });
  }, [shouldScrollIntoView, isRevealed]);

  const toggleLabel = isExpanded ? `Collapse children (${numOfChildren})` : `Expand children (${numOfChildren})`;
  const depth = isRootSpan ? 0 : (guides?.length ?? 0) + 1;
  const [kind, value] = splitSpanName(span.name);
  const hasTrailing = trailing !== undefined;

  const nameCell = (
    <>
      <SpanTreeRail depth={depth} guides={guides ?? []} isLastChild={isLastChild} hasStem={hasChildren && isExpanded} />

      <div
        className="flex min-w-0 flex-1"
        style={{ paddingLeft: depth * SPAN_TREE_INDENT, paddingBlock: SPAN_TREE_PAD_Y }}
      >
        <span
          className="flex shrink-0 items-center justify-center"
          style={{ width: SPAN_TREE_INDENT, height: SPAN_TREE_LINE }}
        >
          <SpanTypeBadge type={span.type} spanUI={spanUI} />
        </span>

        <div className="flex min-w-0 flex-1 flex-col">
          <div data-slot="timeline-name-line" className="flex min-w-0 items-center" style={{ height: SPAN_TREE_LINE }}>
            <button
              type="button"
              className={cn(
                'flex min-w-0 flex-1 cursor-pointer rounded-md px-2 text-left text-foreground',
                focusRingInset,
              )}
            >
              {/* Searchable: the span name is what the timeline search matches on. When the match
                  is in the span's payload instead, the whole name is painted in the indirect color
                  so the row explains its own presence. */}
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
              <Badge
                size="xs"
                data-slot="span-signal-badge"
                title={span.signalLabel}
                className="mr-1 max-w-1/2 min-w-0 shrink"
              >
                <span className="truncate">{span.signalLabel}</span>
              </Badge>
            )}
          </div>

          {/* Duration always stacks under the name. */}
          {meta && (
            <Txt
              as="span"
              variant="caption"
              tone="muted"
              truncate
              numeric
              style={{ marginTop: SPAN_TREE_META_GAP }}
              className="ml-2"
            >
              {meta}
            </Txt>
          )}
        </div>
      </div>

      {/* Expand toggle sits at the end of the row; the slot is always present so names stay aligned. */}
      <div className="flex w-8 shrink-0 justify-center pr-1" style={{ paddingTop: SPAN_TREE_PAD_Y }}>
        {hasChildren && (
          <button
            type="button"
            onClick={e => {
              e.stopPropagation();
              toggleChildren?.();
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
    </>
  );

  return (
    <div
      ref={rowRef}
      aria-label={`View details for span ${span.name}`}
      aria-selected={isSelected}
      // The whole row selects the span; the name button is the keyboard target and its click bubbles here.
      onClick={() => onSpanClick?.(span.id)}
      className={cn('cursor-pointer items-stretch rounded-md hover:bg-fill-subtle', {
        // With a trailing cell the row spans both grid columns (subgrid), so the trailing cells of
        // every row stay aligned while the row's hover, selection and fade cover them too.
        'col-span-2 grid grid-cols-subgrid': hasTrailing,
        'relative flex pl-1': !hasTrailing,
        'opacity-40 dark:opacity-30 [&:hover]:opacity-70 dark:[&:hover]:opacity-60': isFaded,
        'bg-fill-hover': isSelected,
      })}
    >
      {hasTrailing ? (
        <>
          <div className="relative flex min-w-0 items-stretch pl-1">{nameCell}</div>
          <SpanRowTrailing>{trailing}</SpanRowTrailing>
        </>
      ) : (
        nameCell
      )}
    </div>
  );
}
