import type { Edge, EdgeProps, Node, NodeProps } from '@xyflow/react';
import {
  BaseEdge,
  getViewportForBounds,
  Handle,
  MarkerType,
  Position,
  ReactFlowProvider,
  useReactFlow,
  useStore,
} from '@xyflow/react';
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactElement, ReactNode } from 'react';

import { fitWords, wrappedLineCount } from '../lib/circleText';
import {
  fitAllViewport,
  fitDuration,
  fitViewport,
  INITIAL_SETTLE_MS,
  nudgeAxis,
  NUDGE_PADDING,
  uncoveredInsets,
  uncoveredBottomInset,
  uncoveredTopInset,
} from '../lib/fitViewport';
import type { PaneInsets } from '../lib/fitViewport';
import {
  KNOWLEDGE_COUNTED_DOT_SIZE,
  KNOWLEDGE_DOT_HIT_MARGIN,
  KNOWLEDGE_DOT_SIZE,
  READABLE_MIN_ZOOM,
  branchColors,
  graphShape,
  crowdScale,
  isChildPlaceholder,
  isRestCircle,
  isScopeGroup,
  radialLayout,
  REST_BATCH,
} from '../lib/graphShape';
import type { GraphLevel, GraphNodeForm } from '../lib/graphShape';
import { runLayout } from '../lib/layout';
import { linkCountsText } from '../lib/linkCountsText';
import { pagePath, pageRef, scopeTitle } from '../lib/pageAddress';
import type { PageFlowEdge, PageFlowNode } from '../lib/pageGraph';
import { KNOWLEDGE_PAGE_SIZE, grantGraph, pageGraphEdges, pageNeighbourIds, toPageFlow } from '../lib/pageGraph';
import { pageKindLabel, sequenceItemCountLabel } from '../lib/pageKind';
import { childCountLabel } from '../lib/pageTree';
import {
  TIMELINE_CARD_BORDER,
  TIMELINE_CARD_WIDTH,
  TIMELINE_PORT_RING,
  TIMELINE_PORT_SIZE,
  timelineCardHeight,
  timelineCardRowY,
} from '../lib/timelineCard';
import { chooseTooltipSide } from '../lib/tooltipSide';
import type { Box, TooltipPlacementInput, TooltipSide } from '../lib/tooltipSide';
import { KNOWLEDGE_GRAPH_TRANSITION_MS, prefersMotion, useLeavingNodes } from '../lib/useLeavingNodes';
import type {
  KnowledgePageEdge,
  KnowledgePagePayload,
  KnowledgeScopeDenialPayload,
  KnowledgeScopeGrantPayload,
} from '../pageTypes';
import { KnowledgePageCard } from './KnowledgePageCard';
import { KnowledgeTimelineCard } from './KnowledgeTimelineCard';
import type {
  KnowledgeTimelineCardData,
  KnowledgeTimelineCardPort,
  KnowledgeTimelineCardPorts,
  KnowledgeTimelineRowLinks,
} from './KnowledgeTimelineCard';
import { KnowledgeTooltip } from './KnowledgeTooltip';

import { Button } from '@/ds/components/Button';
import { ButtonsGroup } from '@/ds/components/ButtonsGroup';
import { Metadata } from '@/ds/components/Metadata';
import { Txt } from '@/ds/components/Txt';
import './knowledge.css';
import { IconArrowWallUp } from '@/ds/icons/central/IconArrowWallUp';
import { IconCircleInfo } from '@/ds/icons/central/IconCircleInfo';
import { IconLayersTwo } from '@/ds/icons/central/IconLayersTwo';
import { IconPin } from '@/ds/icons/central/IconPin';
import { GraphCanvas } from '@/ds/primitives/graph-canvas';
import { GraphZoomControls } from '@/ds/primitives/graph-zoom-controls';
import { overlaySurfaceStyle, raisedSurfaceStyle, surfaceStateLayerStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

const NO_PANE_INSETS: PaneInsets = { left: 0, right: 0 };
type PaneStyle = CSSProperties & { '--knowledge-pane-left': string };

// A circle is an interactive Card's surface made round: raised fill, rim and shadow, the state layer on hover,
// and the same press. knowledge.css moves the rim to --border-focus for the focused page and keyboard focus, and
// gives a scope its blue outline.
type CircleStyle = CSSProperties & { '--knowledge-color': string };
const CIRCLE_SURFACE = cn(
  raisedSurfaceStyle,
  surfaceStateLayerStyle,
  'transition-[scale] duration-normal ease-out-custom active:scale-99 motion-reduce:transition-none',
);
// A scope keeps the opaque info tint, so its colour coding survives without mixing a see-through blue.
const SCOPE_STYLE: CircleStyle = { '--knowledge-color': 'var(--chart-blue)', background: 'var(--info-subtle)' };
const PAGE_STYLE: CircleStyle = { '--knowledge-color': 'var(--border-focus)' };
// The legend's focused page: the rim knowledge.css gives a selected circle.
const FOCUSED_SWATCH_STYLE: CSSProperties & { '--surface-rim': string } = { '--surface-rim': 'var(--border-focus)' };
/** The least zoom an opened timeline card is shown at to bring its line ends on screen; below it rows can't be read. */
const CARD_MIN_ZOOM = 0.5;
/** The two copies behind a sequence's circle, up and to the right: solid raised circles, never dimmed. */
const SEQUENCE_STACK = [22, 11] as const;
/** A farther page drawn as a named circle: the legend's "Page in another branch" dot grown, same solid grey fill, name in the page background colour to read on it. */
const FAR_FILL = 'var(--muted-foreground)';
const FAR_STYLE: CircleStyle = { '--knowledge-color': FAR_FILL, background: FAR_FILL };

const PARENT_EDGE_STYLE = {
  stroke: 'var(--foreground)',
  strokeOpacity: 0.45,
  strokeDasharray: '4 4',
  strokeWidth: 1,
};
// The line from the focused page's parent: solid cyan with a closed head, apart from every child's dashed grey one.
const UP_EDGE_COLOR = 'var(--chart-cyan)';
const UP_EDGE_STYLE = { stroke: UP_EDGE_COLOR, strokeWidth: 1.5 };
const UP_ARROW = { type: MarkerType.ArrowClosed, color: UP_EDGE_COLOR, width: 14, height: 14 };
const MENTION_EDGE_COLOR = 'var(--chart-blue)';
// An open chevron in the dashed line's muted tone, at the child end: distinct from a mention's filled blue head.
const PARENT_ARROW_COLOR = 'var(--muted-foreground)';
const PARENT_ARROW = { type: MarkerType.Arrow, color: PARENT_ARROW_COLOR, width: 12, height: 12, strokeWidth: 1.5 };
// Grants: purple dash-dot from the principal scope to the scope it reaches, so neither colour nor pattern
// alone tells it apart from a parent or mention line.
const GRANT_EDGE_COLOR = 'var(--chart-purple)';
const GRANT_EDGE_STYLE = { stroke: GRANT_EDGE_COLOR, strokeWidth: 1.25, strokeDasharray: '8 3 2 3' };
const GRANT_ARROW = { type: MarkerType.ArrowClosed, color: GRANT_EDGE_COLOR, width: 13, height: 13 };
// A `none` rule: red, short dashes, a bar at the end instead of a head, so it reads as "stops here", not "reaches".
const DENIAL_EDGE_COLOR = 'var(--chart-red)';
const DENIAL_EDGE_STYLE = { stroke: DENIAL_EDGE_COLOR, strokeWidth: 1.25, strokeDasharray: '3 3' };
// A declared principal with no scope page yet: same size as a scope, dashed outline, nothing to open.
// Body links: a thin green line with a filled head, so a link written in a page reads apart from a note's
// mention (blue, weighted by count) and from the dashed parent line.
const LINK_EDGE_COLOR = 'var(--chart-green)';
const LINK_EDGE_STYLE = { stroke: LINK_EDGE_COLOR, strokeWidth: 1 };
const LINK_ARROW = { type: MarkerType.ArrowClosed, color: LINK_EDGE_COLOR, width: 12, height: 12 };
// Links of the selected page, by direction: green out of it, orange and dashed into it.
const IN_EDGE_COLOR = 'var(--chart-orange)';
const DIRECTION_EDGE_STYLE = {
  out: { stroke: LINK_EDGE_COLOR },
  in: { stroke: IN_EDGE_COLOR, strokeDasharray: '6 3' },
} as const;
const DIRECTION_ARROW = {
  out: LINK_ARROW,
  in: { type: MarkerType.ArrowClosed, color: IN_EDGE_COLOR, width: 12, height: 12 },
};
// The open card's lines draw wider; the arrowhead scales with the stroke, so a slightly bigger marker on top
// makes it read on a dark canvas.
const ITEM_ARROW = {
  out: { ...LINK_ARROW, width: 11, height: 11 },
  in: { ...DIRECTION_ARROW.in, width: 11, height: 11 },
};
// A parent line out to a dot: thin and faint, with no head, so rings of dots don't turn into a thicket.
const DOT_PARENT_EDGE_STYLE = { stroke: 'var(--foreground)', strokeOpacity: 0.2, strokeWidth: 1 };
const PLACEHOLDER_STYLE = {
  background: 'var(--card)',
  borderColor: 'var(--chart-purple)',
  borderStyle: 'dashed',
  borderWidth: 1,
};

/**
 * The pin badge sits on the circle's rim at its top-right (45°).
 */
function pinBadgeStyle(size: number) {
  const badge = 20;
  const offset = (size / 2) * (1 - Math.SQRT1_2);
  return {
    badge,
    style: { width: badge, height: badge, top: offset, right: offset, transform: 'translate(50%, -50%)' },
  };
}

type PageNodeData = PageFlowNode['data'] & {
  pinned: boolean;
  form: GraphNodeForm;
  /** A dot's colour: its branch around the focus. */
  color?: string;
  /** Child count on a page whose children aren't drawn yet, e.g. `281` or `1000+`. */
  badge?: string;
  /** Where the page sits, from its root scope down, for a dot's tooltip. */
  path: string;
  /** Links into and out of the page that aren't drawn. */
  hiddenLinks?: { in: number; out: number };
  /** Where a page is addressed, e.g. `org:acme#policies/refunds`, for a dot's tooltip. */
  ref?: string;
  /** All links into and out of the page, drawn or not, for a dot's tooltip. */
  links?: { in: number; out: number };
  /** Of `links`, how many go to pages the graph doesn't draw; only on the page under the pointer. */
  notShown?: number;
  /** Write the dot's links in and out inside it. */
  showCount?: boolean;
  /** A scope or an ancestor of the focus: a circle that says it sits above other pages. */
  level?: GraphLevel;
  /** The focused page's parent: its circle says so. */
  isParent?: boolean;
  /** A page the focus links to or from rather than one of its neighbours in the hierarchy: drawn faded. */
  far?: boolean;
};

/** How long a focus change loads before the graph says so. */
const LOADING_HINT_DELAY_MS = 150;
/** How long it holds the old layout for pages that never arrive before drawing what it has. */
const LOADING_RELEASE_MS = 4000;

/** Most a tooltip is enlarged to offset a zoomed-out graph. */
const TOOLTIP_MAX_SCALE = 3;

/** Screen-space box of an element. */
function boxOf(el: Element): Box {
  const { left, top, right, bottom } = el.getBoundingClientRect();
  return { left, top, right, bottom };
}

/** The highlighted lines of the graph as screen-space segments, where the browser can measure them. */
function drawnLines(root: Element): TooltipPlacementInput['lines'] {
  const lines: Array<{ from: { x: number; y: number }; to: { x: number; y: number } }> = [];
  for (const path of root.querySelectorAll<SVGPathElement>('.react-flow__edge-path')) {
    if (typeof path.getTotalLength !== 'function' || typeof path.getScreenCTM !== 'function') continue;
    const matrix = path.getScreenCTM();
    if (!matrix) continue;
    const length = path.getTotalLength();
    const start = path.getPointAtLength(0);
    const end = path.getPointAtLength(length);
    lines.push({
      from: {
        x: matrix.a * start.x + matrix.c * start.y + matrix.e,
        y: matrix.b * start.x + matrix.d * start.y + matrix.f,
      },
      to: { x: matrix.a * end.x + matrix.c * end.y + matrix.e, y: matrix.b * end.x + matrix.d * end.y + matrix.f },
    });
  }
  return lines;
}

/** Where a tooltip sits against its dot, and which way it grows from it. */
const TOOLTIP_PLACEMENT: Record<TooltipSide, { tip: string; transform: string; origin: string; tail: string }> = {
  top: {
    tip: 'bottom-full left-1/2 mb-2',
    transform: 'translateX(-50%)',
    origin: 'bottom center',
    tail: 'top-full left-1/2 -translate-x-1/2 -translate-y-1/2 border-r border-b',
  },
  bottom: {
    tip: 'top-full left-1/2 mt-2',
    transform: 'translateX(-50%)',
    origin: 'top center',
    tail: 'bottom-full left-1/2 -translate-x-1/2 translate-y-1/2 border-l border-t',
  },
  right: {
    tip: 'left-full top-1/2 ml-2',
    transform: 'translateY(-50%)',
    origin: 'center left',
    tail: 'right-full top-1/2 translate-x-1/2 -translate-y-1/2 border-l border-b',
  },
  left: {
    tip: 'right-full top-1/2 mr-2',
    transform: 'translateY(-50%)',
    origin: 'center right',
    tail: 'left-full top-1/2 -translate-x-1/2 -translate-y-1/2 border-r border-t',
  },
};

/** The mark on a circle for a page that sits above others: layers for a scope, an up arrow for an ancestor page. */
function LevelIcon({ level }: { level: GraphLevel }) {
  const Icon = level === 'scope' ? IconLayersTwo : IconArrowWallUp;
  return (
    <Icon aria-hidden data-testid={`knowledge-level-icon-${level}`} className="inline-block size-icon-xs shrink-0" />
  );
}

/** A group's count is already in its name; what it needs to say is how to see its members. */
function dotHint(page: KnowledgePagePayload): string | undefined {
  if (isChildPlaceholder(page)) return 'Hover or click to load them';
  if (isScopeGroup(page)) return 'Click to show them';
  return undefined;
}

function childrenText(page: KnowledgePagePayload): string | undefined {
  if (!page.childCount) return undefined;
  const noun = page.childCount === 1 ? 'child' : 'children';
  return `${childCountLabel(page)} ${noun}`;
}

function dotLabel({ page, path, links, notShown }: PageNodeData): string {
  const hint = dotHint(page);
  const children = hint ? undefined : childrenText(page);
  const linkText = links && (links.in > 0 || links.out > 0) ? linkCountsText(links, notShown) : undefined;
  return [page.name, hint ?? path, children, linkText].filter(Boolean).join(', ');
}

/** A page far from the focus: a small coloured dot that names itself on hover. */
function DotNode({ data }: { data: PageNodeData }) {
  const { page, size, color, path, ref, links, notShown } = data;
  const [hover, setHover] = useState(false);
  const dotRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [side, setSide] = useState<TooltipSide>('top');
  // The graph is often zoomed far out; the tooltip is scaled back up so it stays as readable as the page.
  // Only a hovered dot reads the zoom: every dot subscribing would re-render them all on each zoom frame.
  const zoom = useStore(state => (hover ? state.transform[2] : 1));
  const tipScale = Math.min(Math.max(1 / zoom, 1), TOOLTIP_MAX_SCALE);
  const standIn = isChildPlaceholder(page);
  const group = isScopeGroup(page);
  const hint = dotHint(page);
  const kind = pageKindLabel(page);
  const label = dotLabel(data);
  // Pick the side that covers the least: not another page or dot, not the highlighted lines, not the legend or Back.
  useLayoutEffect(() => {
    const dot = dotRef.current;
    const tip = tipRef.current;
    const graph = dot?.closest('.knowledge-graph');
    if (!hover || !dot || !tip || !graph) return;
    const dotBox = boxOf(dot);
    const tipBox = boxOf(tip);
    const scaledWidth = tip.offsetWidth * tipScale;
    const scaledHeight = tip.offsetHeight * tipScale;
    if (!scaledWidth || !scaledHeight) return;
    const obstacles = [
      ...graph.querySelectorAll('[data-testid="knowledge-page-node"], [data-testid="knowledge-page-dot"]'),
      ...(graph.parentElement ?? graph).querySelectorAll(
        '[aria-label="Legend"], [data-testid="knowledge-graph-back"], [data-knowledge-graph-zoom]',
      ),
    ]
      .map(boxOf)
      .filter(
        box =>
          box.right > box.left &&
          !(box.left === tipBox.left && box.top === tipBox.top) &&
          !(box.left === dotBox.left && box.top === dotBox.top),
      );
    setSide(
      chooseTooltipSide({
        dot: dotBox,
        tip: { width: scaledWidth, height: scaledHeight },
        gap: 8,
        bounds: boxOf(graph),
        obstacles,
        lines: drawnLines(graph),
      }),
    );
  }, [hover, tipScale]);
  const placement = TOOLTIP_PLACEMENT[side];
  return (
    <div
      ref={dotRef}
      data-testid="knowledge-page-dot"
      data-page-id={page.id}
      data-page-type={standIn ? 'stand-in' : group ? 'group' : page.isScope ? 'scope' : 'page'}
      aria-label={label}
      className="relative cursor-pointer transition-opacity"
      style={{ width: size, height: size, opacity: standIn ? 0.5 : undefined }}
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
    >
      {/* A larger target than the dot itself, so a small dot is easy to hit; it is part of the dot, so hover and click land here too. */}
      <span
        aria-hidden
        data-testid="knowledge-dot-hit-area"
        className="absolute rounded-full"
        style={{ inset: -KNOWLEDGE_DOT_HIT_MARGIN }}
      />
      <div
        className="size-full rounded-full border"
        style={{
          background: standIn ? 'transparent' : (color ?? 'var(--muted-foreground)'),
          borderColor: color ?? 'var(--muted-foreground)',
          borderStyle: standIn ? 'dashed' : 'solid',
        }}
      >
        {data.showCount && !standIn && !group && links && links.in + links.out > 0 ? (
          <span className="flex size-full items-center justify-center">
            <Txt as="span" variant="meta" data-testid="knowledge-dot-count" style={{ color: 'var(--background)' }}>
              {links.in + links.out}
            </Txt>
          </span>
        ) : null}
      </div>
      {hover ? (
        <div
          role="tooltip"
          ref={tipRef}
          data-side={side}
          className={`pointer-events-none absolute ${placement.tip} flex w-max max-w-72 flex-col rounded-md border border-border bg-card px-2 py-1 shadow-overlay`}
          style={{ transform: `${placement.transform} scale(${tipScale})`, transformOrigin: placement.origin }}
        >
          <span
            data-testid="knowledge-tooltip-tail"
            aria-hidden
            className={`absolute size-2 rotate-45 border-border bg-card ${placement.tail}`}
          />
          {hint ? (
            <>
              <Txt as="span" variant="label" tone="ink">
                {page.name}
              </Txt>
              <Txt as="span" variant="meta" tone="muted">
                <Metadata>
                  {group && <Metadata.Item>{path}</Metadata.Item>}
                  <Metadata.Item>{hint}</Metadata.Item>
                </Metadata>
              </Txt>
            </>
          ) : (
            <KnowledgePageCard
              name={page.name}
              kind={kind}
              pageRef={ref}
              path={path}
              childCount={page.childCount ? childCountLabel(page) : undefined}
              links={links}
              notShown={notShown}
            />
          )}
        </div>
      ) : null}
      <Handle type="target" position={Position.Top} className="invisible" />
      <Handle type="source" position={Position.Bottom} className="invisible" />
    </div>
  );
}

/** Below this a circle uses the small type and two lines of name. */
const COMPACT_CIRCLE_SIZE = 96;
/** The share of a circle's width its text may use; a circle is narrower toward the top and bottom. */
const CIRCLE_TEXT_SHARE = 0.74;
/** The size of a circle's name: the `body-sm` text size, and `caption` in a compact circle. */
const NAME_PX = 13;
const COMPACT_NAME_PX = 12;

/** A scope or page: its kind on top, its name below, both inside the circle; far pages draw as dots. */
function PageNodeComponent({ data }: NodeProps<PageFlowNode & { data: PageNodeData }>) {
  if (data.form === 'dot') return <DotNode data={data} />;
  const { page, size, selected, pinned, badge } = data;
  const group = isScopeGroup(page);
  const kind = pageKindLabel(page);
  const placeholder = isPlaceholder(page);
  const rest = isRestCircle(page);
  const sequence = !placeholder && !rest && !group && !page.isScope && !!page.sequence;
  const itemCount = sequence && !data.far ? sequenceItemCountLabel(page) : null;
  // A smaller circle gets smaller type and fewer lines, and the text keeps to the width of the circle's middle.
  const compact = size < COMPACT_CIRCLE_SIZE;
  const fit = (size * CIRCLE_TEXT_SHARE) / (compact ? COMPACT_NAME_PX : NAME_PX);
  const tip = circleTooltip(data, kind);
  const caption = circleCaption(data, kind);
  const showCaption = !data.far && (caption || data.level);
  return (
    <div
      data-testid="knowledge-page-node"
      data-page-id={page.id}
      data-page-type={
        placeholder
          ? 'placeholder'
          : rest
            ? 'rest'
            : group
              ? 'group'
              : page.isScope
                ? 'scope'
                : sequence
                  ? 'sequence'
                  : 'page'
      }
      className={`relative isolate transition-opacity ${placeholder ? 'cursor-default' : 'cursor-pointer'}`}
      style={{ width: size, height: size }}
      aria-label={tip}
    >
      {sequence
        ? SEQUENCE_STACK.map(offset => (
            <span
              key={offset}
              aria-hidden
              data-testid="knowledge-sequence-stack"
              className={cn('pointer-events-none absolute inset-0 -z-10 rounded-full', raisedSurfaceStyle)}
              style={{ transform: `translate(${offset}px, -${offset}px)` }}
            />
          ))
        : null}
      <CircleTooltip label={circleHoverLabel(data, kind, fit, compact)} name={scopeTitle(page)}>
        <div
          className={cn(
            'knowledge-circle flex size-full flex-col items-center justify-center gap-0.5 overflow-hidden rounded-full text-center [overflow-wrap:normal]',
            CIRCLE_SURFACE,
            rest && 'hover:border-foreground',
          )}
          data-selected={selected || undefined}
          data-scope={page.isScope || undefined}
          data-far={data.far || undefined}
          style={{
            ...(placeholder || rest
              ? PLACEHOLDER_STYLE
              : data.far
                ? FAR_STYLE
                : page.isScope
                  ? SCOPE_STYLE
                  : PAGE_STYLE),
            paddingInline: size * ((1 - CIRCLE_TEXT_SHARE) / 2),
          }}
        >
          {showCaption ? (
            <Txt
              as="span"
              variant="caption"
              tone={page.isScope ? undefined : 'muted'}
              className="pointer-events-none max-w-full"
              style={page.isScope ? { color: 'var(--chart-blue)' } : undefined}
              data-testid={page.isScope ? 'knowledge-scope-caption' : 'knowledge-page-caption'}
            >
              <span className="flex max-w-full items-center justify-center gap-1.5">
                {data.level ? <LevelIcon level={data.level} /> : null}
                {caption ? <span className="truncate">{caption}</span> : null}
              </span>
            </Txt>
          ) : null}
          <Txt
            as="span"
            variant={compact ? 'caption' : 'body-sm'}
            tone="ink"
            lines={compact ? 2 : 3}
            className="pointer-events-none max-w-full"
            style={data.far ? { color: 'var(--background)' } : undefined}
            data-testid="knowledge-circle-name"
          >
            <BreakAtColons text={fitWords(scopeTitle(page), fit)} />
          </Txt>
          {itemCount ? (
            <Txt
              as="span"
              variant="caption"
              tone="muted"
              wrap="nowrap"
              numeric
              className="pointer-events-none"
              data-testid="knowledge-sequence-item-count"
            >
              {itemCount}
            </Txt>
          ) : null}
        </div>
      </CircleTooltip>
      {pinned ? <PinBadge size={size} /> : null}
      {data.hiddenLinks && (data.hiddenLinks.in > 0 || data.hiddenLinks.out > 0) ? (
        <KnowledgeTooltip label={linkCountsText(data.hiddenLinks)}>
          <span
            data-testid="knowledge-hidden-links"
            aria-label={linkCountsText(data.hiddenLinks)}
            className="absolute bottom-full left-1/2 -mb-1 flex -translate-x-1/2 gap-1 rounded-full border border-border bg-card px-1.5 shadow-raised"
          >
            {data.hiddenLinks.in > 0 ? (
              <Txt as="span" variant="meta" style={{ color: 'var(--chart-orange)' }}>
                →{data.hiddenLinks.in}
              </Txt>
            ) : null}
            {data.hiddenLinks.out > 0 ? (
              <Txt as="span" variant="meta" style={{ color: LINK_EDGE_COLOR }}>
                {data.hiddenLinks.out}→
              </Txt>
            ) : null}
          </span>
        </KnowledgeTooltip>
      ) : null}
      {badge ? (
        <KnowledgeTooltip label={`${badge} children, not all drawn`}>
          <span
            data-testid="knowledge-child-count-badge"
            aria-label={`${badge} children, not all drawn`}
            className="absolute top-full left-1/2 -mt-1 -translate-x-1/2 rounded-full border border-border bg-card px-1.5 shadow-raised"
          >
            <Txt as="span" variant="meta" tone="ink">
              {badge}
            </Txt>
          </span>
        </KnowledgeTooltip>
      ) : null}
      <Handle type="target" position={Position.Top} className="invisible" />
      <Handle type="source" position={Position.Bottom} className="invisible" />
    </div>
  );
}

/**
 * The word above a circle's name, if any. A plain page's surface already says Page, a scope's blue says Scope,
 * and a parent page's up icon says Parent: writing them again crowds the name and truncates in a small circle.
 * A scope's own display label (Organization, Team) says more than its colour, so it stays.
 */
function circleCaption(data: PageNodeData, kind: string): string | undefined {
  if (isRestCircle(data.page)) return 'More';
  if (data.isParent && !data.page.isScope) return undefined;
  if (kind === 'Page' || kind === 'Scope') return undefined;
  return kind;
}

function circleTooltip(data: PageNodeData, kind: string): string {
  const { page, links, notShown } = data;
  if (isPlaceholder(page)) return `${kind}: ${page.address}. Nothing written to it yet.`;
  if (isRestCircle(page)) {
    return `Show ${Math.min(REST_BATCH, page.childCount ?? REST_BATCH)} more of ${page.childCount ?? 'the rest'}`;
  }
  if (isScopeGroup(page)) return `${page.name}: click to show them`;
  const named = circleName(page, kind);
  // What the circle's badges show, so a screen reader hears them too.
  const counts = [
    data.badge ? `${data.badge} children, not all drawn` : undefined,
    links && links.in + links.out > 0 ? linkCountsText(links, notShown) : undefined,
  ].filter(Boolean);
  return counts.length ? `${named}: ${counts.join(', ')}` : named;
}

/** The hovered page's data and name, once it knows how many of its links lead to pages not drawn. */
function withNotShown(node: { data: PageNodeData }, notShown: number) {
  const data = { ...node.data, notShown };
  return { data, ariaLabel: nodeLabel(data) };
}

/** A circle's name as a screen reader hears it: a scope with its kind and address, a sequence with its items. */
function circleName(page: KnowledgePagePayload, kind: string): string {
  if (page.isScope && page.address) {
    const title = scopeTitle(page);
    return title === page.address ? `${kind}: ${title}` : `${kind}: ${title} (${page.address})`;
  }
  const items = page.isScope ? undefined : sequenceItemCountLabel(page);
  return items ? `${kind}: ${page.name}, ${items}` : page.name;
}

/**
 * What hovering a circle adds. A placeholder, "More" or group circle says what a click does; a scope adds its
 * address; a page's circle already shows its kind, name and counts, so it only adds the full name when the circle
 * cuts it short.
 */
function circleHoverLabel(data: PageNodeData, kind: string, fit: number, compact: boolean): string | undefined {
  const { page } = data;
  if (isPlaceholder(page) || isRestCircle(page) || isScopeGroup(page)) return circleTooltip(data, kind);
  const name = scopeTitle(page);
  // Two scopes can share a name (Team at team:a and team:b); their addresses tell them apart.
  if (page.isScope && page.address && name !== page.address) return `${name} (${page.address})`;
  const cut = fitWords(name, fit) !== name || wrappedLineCount(name, fit) > (compact ? 2 : 3);
  return cut ? name : undefined;
}

/** Zoomed too far out to read, a circle hovers with its name even when nothing is cut. */
function CircleTooltip({ label, name, children }: { label?: string; name: string; children: ReactElement }) {
  const unreadable = useStore(state => state.transform[2] < READABLE_MIN_ZOOM);
  return <KnowledgeTooltip label={label ?? (unreadable ? name : undefined)}>{children}</KnowledgeTooltip>;
}

/** What a page node is called for keyboard and screen readers: what its hover card says. */
function nodeLabel(data: PageNodeData): string {
  return data.form === 'dot' ? dotLabel(data) : circleTooltip(data, pageKindLabel(data.page));
}

function isPlaceholder(page: KnowledgePagePayload): boolean {
  return page.id.startsWith('unplaced:');
}

/** Lets a scope address like `role:acme:admin` wrap after a colon instead of mid-word. */
function BreakAtColons({ text }: { text: string }) {
  const parts = text.split(':');
  return (
    <>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {part}
          {index < parts.length - 1 ? (
            <>
              :<wbr />
            </>
          ) : null}
        </Fragment>
      ))}
    </>
  );
}

function PinBadge({ size }: { size: number }) {
  const { badge, style } = pinBadgeStyle(size);
  return (
    <span
      data-testid="knowledge-pin-badge"
      className="absolute flex items-center justify-center rounded-full bg-badge-amber-strong text-badge-amber-foreground shadow-raised"
      style={style}
      aria-label="Pinned"
    >
      <IconPin size={Math.round(badge * 0.6)} aria-hidden />
    </span>
  );
}

/** A colour the legend explains: the circle the dots of that colour hang under. */
interface LegendBranch {
  id: string;
  name: string;
  color: string;
  scope: boolean;
}

type RimEdgeData = PageFlowEdge['data'] & { from: Circle; to: Circle };
interface Circle {
  x: number;
  y: number;
  r: number;
  /** An open timeline card: the line stops on this box's outline instead of a rim. */
  box?: { width: number; height: number };
}

/** How far from its centre a line leaving in direction (ux, uy) meets the shape's outline. */
function reach(shape: Circle, ux: number, uy: number) {
  if (!shape.box) return shape.r;
  const across = Math.abs(ux) > 1e-9 ? shape.box.width / 2 / Math.abs(ux) : Infinity;
  const down = Math.abs(uy) > 1e-9 ? shape.box.height / 2 / Math.abs(uy) : Infinity;
  return Math.min(across, down);
}

/** A straight line from one circle's rim to the other's, so lines never loop or hide behind circles. */
function rimToRim(from: Circle, to: Circle, gap = 3) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy) || 1;
  const ux = dx / length;
  const uy = dy / length;
  const fromReach = reach(from, ux, uy) + gap;
  const toReach = reach(to, ux, uy) + gap;
  return {
    x1: from.x + ux * fromReach,
    y1: from.y + uy * fromReach,
    x2: to.x - ux * toReach,
    y2: to.y - uy * toReach,
  };
}

/** A short bar across the line's end, 12px long, where a denial stops. */
function denialBar(x1: number, y1: number, x2: number, y2: number) {
  const length = Math.hypot(x2 - x1, y2 - y1) || 1;
  const nx = -(y2 - y1) / length;
  const ny = (x2 - x1) / length;
  return `M ${x2 + nx * 6} ${y2 + ny * 6} L ${x2 - nx * 6} ${y2 - ny * 6}`;
}

function RimEdgeComponent({ id, data, style, markerEnd }: EdgeProps<Edge<RimEdgeData>>) {
  if (!data) return null;
  const { x1, y1, x2, y2 } = rimToRim(data.from, data.to);
  const mention = data.kind === 'mention';
  const path = `M ${x1} ${y1} L ${x2} ${y2}`;
  return (
    <>
      <BaseEdge id={id} path={path} style={style} markerEnd={markerEnd} interactionWidth={mention ? 20 : 0} />
      {data.kind === 'grant' && data.role ? (
        // A wide invisible path over the line, so hovering it names the access level.
        <path
          d={path}
          fill="none"
          stroke="transparent"
          strokeWidth={14}
          data-testid="knowledge-grant-edge"
          data-role={data.role}
          aria-label={`Grants ${data.role}`}
        >
          <title>{`Grants ${data.role}`}</title>
        </path>
      ) : null}
      {data.kind === 'denial' ? (
        <>
          <path d={denialBar(x1, y1, x2, y2)} stroke={DENIAL_EDGE_COLOR} strokeWidth={2.5} />
          <path
            d={path}
            fill="none"
            stroke="transparent"
            strokeWidth={14}
            data-testid="knowledge-denial-edge"
            aria-label="No access"
          >
            <title>No access</title>
          </path>
        </>
      ) : null}
    </>
  );
}

/** A line between one row of the open timeline card and the page, or item tag, at the link's other end. */
type ItemEdgeData = {
  kind: 'item';
  direction: 'in' | 'out';
  count: number;
  /** The item whose row the line leaves, and the card side it leaves from. */
  itemId: string;
  side: 'left' | 'right';
  /** The middle of the row's dot, on the card side that faces the other end. */
  row: { x: number; y: number };
  /** The middle of the dot at the other end, just outside that circle's rim or that tag's side. */
  end: { x: number; y: number };
};

// How far from a dot's middle a line stops: the dot's edge plus its ring, so the line meets the dot, not its middle.
const PORT_REACH = TIMELINE_PORT_SIZE / 2 + TIMELINE_PORT_RING;
const ITEM_LINE_WIDTH = 1.5;

function ItemEdgeComponent({ id, data, style, markerEnd }: EdgeProps<Edge<ItemEdgeData>>) {
  if (!data) return null;
  const { row, end } = data;
  const length = Math.hypot(end.x - row.x, end.y - row.y) || 1;
  const ux = (end.x - row.x) / length;
  const uy = (end.y - row.y) / length;
  // Each end stops at its dot's edge.
  const atRow = { x: row.x + ux * PORT_REACH, y: row.y + uy * PORT_REACH };
  const atEnd = { x: end.x - ux * PORT_REACH, y: end.y - uy * PORT_REACH };
  // Out of the item, the line runs from the row to the other end; into it, from the other end to the row.
  const [from, to] = data.direction === 'out' ? [atRow, atEnd] : [atEnd, atRow];
  const color = data.direction === 'out' ? LINK_EDGE_COLOR : IN_EDGE_COLOR;
  return (
    <>
      <BaseEdge id={id} path={`M ${from.x} ${from.y} L ${to.x} ${to.y}`} style={style} markerEnd={markerEnd} />
      <circle
        data-testid="knowledge-timeline-end-port"
        data-direction={data.direction}
        cx={end.x}
        cy={end.y}
        // The stroke is the ring: it covers from the dot's edge out to the ring's edge.
        r={TIMELINE_PORT_SIZE / 2 + TIMELINE_PORT_RING / 2}
        fill={color}
        stroke="var(--background)"
        strokeWidth={TIMELINE_PORT_RING}
        className="pointer-events-none"
      />
    </>
  );
}

const edgeTypes = { rim: memo(RimEdgeComponent), item: memo(ItemEdgeComponent) };

type TimelineNodeData = PageNodeData & {
  card: KnowledgeTimelineCardData;
  hiddenItemLinks: ReadonlyMap<string, number>;
  itemLinkCounts: ReadonlyMap<string, KnowledgeTimelineRowLinks>;
  onNewer?: () => void;
  onOlder?: () => void;
  onOpenItem?: (itemId: string) => void;
  ports: KnowledgeTimelineCardPorts;
  activeItemId: string | null;
  onPointItem: (itemId: string | null) => void;
  onTapItem: (itemId: string) => void;
};

/** The selected timeline, opened in place: a card of its items where its circle would be. */
function TimelineNodeComponent({ data }: NodeProps<Node<TimelineNodeData>>) {
  return (
    <div data-testid="knowledge-page-node" data-page-id={data.page.id} data-page-type="timeline" className="relative">
      <KnowledgeTimelineCard
        name={scopeTitle(data.page)}
        data={data.card}
        pageLinks={data.links}
        hiddenLinks={data.hiddenItemLinks}
        itemLinks={data.itemLinkCounts}
        selected={data.selected}
        onNewer={data.onNewer}
        onOlder={data.onOlder}
        onOpenItem={data.onOpenItem}
        ports={data.ports}
        activeItemId={data.activeItemId}
        onPointItem={data.onPointItem}
        onTapItem={data.onTapItem}
        className="cursor-default"
      />
      <Handle type="target" position={Position.Top} className="invisible" />
      <Handle type="source" position={Position.Bottom} className="invisible" />
    </div>
  );
}

const ITEM_TAG_WIDTH = 132;
const ITEM_TAG_HEIGHT = 22;
const ITEM_TAG_GAP = 4;

type ItemTagData = { pageId: string; itemId: string; title: string };

/** A small tag beside another timeline's circle, naming the item there that a link ends on. */
function ItemTagComponent({ data }: NodeProps<Node<ItemTagData>>) {
  return (
    <div
      data-testid="knowledge-item-tag"
      data-page-id={data.pageId}
      data-item-id={data.itemId}
      title={data.title}
      className="knowledge-circle flex items-center rounded-full border bg-card px-2 shadow-raised"
      style={{ width: ITEM_TAG_WIDTH, height: ITEM_TAG_HEIGHT, borderColor: 'var(--border-strong)' }}
    >
      <Txt as="span" variant="meta" tone="ink" truncate>
        {data.title}
      </Txt>
      <Handle type="target" position={Position.Left} className="invisible" />
      <Handle type="source" position={Position.Right} className="invisible" />
    </div>
  );
}

const nodeTypes = {
  page: memo(PageNodeComponent),
  timeline: memo(TimelineNodeComponent),
  itemTag: memo(ItemTagComponent),
};

/** The box around laid-out circles, in graph coordinates; `null` when there are none. */
function graphBounds(nodes: Array<{ position: { x: number; y: number }; width?: number; height?: number }>) {
  if (nodes.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    minX = Math.min(minX, node.position.x);
    minY = Math.min(minY, node.position.y);
    maxX = Math.max(maxX, node.position.x + (node.width ?? 0));
    maxY = Math.max(maxY, node.position.y + (node.height ?? 0));
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

const LEGEND_SWATCH = cn('knowledge-circle inline-block size-3 shrink-0 rounded-full', raisedSurfaceStyle);

/** One column for every legend mark, so circles, lines and icons of different widths line their labels up. */
function LegendMark({ children }: { children: ReactNode }) {
  return (
    <span aria-hidden className="flex w-4 shrink-0 justify-center">
      {children}
    </span>
  );
}

/** The line styles the graph draws, which its legend names. */
type EdgeStyleKey = 'out' | 'in' | 'mention' | 'link' | 'grant' | 'denial' | 'dot-parent' | 'parent' | 'up';

/** What the circles, lines and badge mean. */
function GraphLegend({
  drawn,
  counts,
  dots,
  linkEnds,
  focused,
  levels,
  branches,
  sequences,
  pins,
  collapsible,
}: {
  collapsible?: boolean;
  /** A pinned page is drawn with its badge. */
  pins: boolean;
  /** A timeline or ordered page is drawn, with its stack. */
  sequences: boolean;
  /** The line styles on screen right now; the legend explains those and only those. */
  drawn: ReadonlySet<EdgeStyleKey>;
  /** Some circle carries an in/out link badge. */
  counts: boolean;
  dots: boolean;
  /** Link ends drawn as circles in the farther-page grey. */
  linkEnds: boolean;
  /** A page is focused, drawn larger and ringed at the centre. */
  focused: boolean;
  /** Which kinds of higher-level circle are drawn, to explain their icons. */
  levels: GraphLevel[];
  /** The branches dots are coloured by, each named for the circle it hangs under. */
  branches: LegendBranch[];
}) {
  const [pinned, setPinned] = useState(!collapsible);
  const [peeking, setPeeking] = useState(false);
  const open = pinned || peeking;
  return (
    <div
      className="absolute top-[calc(var(--knowledge-toolbar-inset,0px)+0.75rem)] left-3 z-10 flex translate-x-(--knowledge-pane-left) flex-col items-start gap-1.5 transition-transform duration-slow ease-out-custom motion-reduce:transition-none"
      onPointerEnter={collapsible ? () => setPeeking(true) : undefined}
      onPointerLeave={collapsible ? () => setPeeking(false) : undefined}
    >
      {collapsible ? (
        <Button
          size="sm"
          icon={<IconCircleInfo />}
          aria-expanded={open}
          onFocus={() => setPeeking(true)}
          onBlur={() => setPeeking(false)}
          onClick={() => {
            setPinned(current => !current);
            setPeeking(false);
          }}
        >
          Legend
        </Button>
      ) : null}
      <ul
        aria-label="Legend"
        hidden={collapsible && !open}
        className={cn(
          'pointer-events-none flex flex-col gap-1 rounded-lg px-3 py-2',
          collapsible ? overlaySurfaceStyle : raisedSurfaceStyle,
        )}
      >
        <li className="flex items-center gap-2">
          <LegendMark>
            <span className={LEGEND_SWATCH} style={SCOPE_STYLE} data-scope aria-hidden />
          </LegendMark>
          <Txt as="span" variant="meta" tone="muted">
            Scope
          </Txt>
        </li>
        {levels.includes('scope') ? (
          <li className="flex items-center gap-2" data-testid="knowledge-legend-level-scope">
            <LegendMark>
              <IconLayersTwo aria-hidden tone="muted" className="size-icon-xs shrink-0" />
            </LegendMark>
            <Txt as="span" variant="meta" tone="muted">
              Scope, above its pages
            </Txt>
          </li>
        ) : null}
        {levels.includes('ancestor') ? (
          <li className="flex items-center gap-2" data-testid="knowledge-legend-level-ancestor">
            <LegendMark>
              <IconArrowWallUp aria-hidden tone="muted" className="size-icon-xs shrink-0" />
            </LegendMark>
            <Txt as="span" variant="meta" tone="muted">
              Page above the focus
            </Txt>
          </li>
        ) : null}
        <li className="flex items-center gap-2">
          <LegendMark>
            <span className={LEGEND_SWATCH} aria-hidden />
          </LegendMark>
          <Txt as="span" variant="meta" tone="muted">
            Page
          </Txt>
        </li>
        {sequences ? (
          <li className="flex items-center gap-2" data-testid="knowledge-legend-sequence">
            <LegendMark>
              <span className="relative inline-flex shrink-0" aria-hidden>
                <span className={cn(LEGEND_SWATCH, 'absolute')} style={{ transform: 'translate(3px, -3px)' }} />
                <span className={cn(LEGEND_SWATCH, 'relative')} />
              </span>
            </LegendMark>
            <Txt as="span" variant="meta" tone="muted">
              Timeline or ordered list: holds items, listed on the Page tab
            </Txt>
          </li>
        ) : null}
        {focused ? (
          <li className="flex items-center gap-2" data-testid="knowledge-legend-focused">
            <LegendMark>
              <span className={LEGEND_SWATCH} style={FOCUSED_SWATCH_STYLE} aria-hidden />
            </LegendMark>
            <Txt as="span" variant="meta" tone="muted">
              Focused page
            </Txt>
          </li>
        ) : null}
        {dots || linkEnds ? (
          <li className="flex items-center gap-2" data-testid="knowledge-legend-dot">
            <LegendMark>
              <span className="inline-block size-2 shrink-0 rounded-full bg-muted-foreground" aria-hidden />
            </LegendMark>
            <Txt as="span" variant="meta" tone="muted">
              Page in another branch
            </Txt>
          </li>
        ) : null}
        {/* One parent group reads generically; several would look identical, so each row names its parent. */}
        {branches.slice(0, LEGEND_BRANCH_CAP).map(branch => (
          <li key={branch.id} className="flex items-center gap-2" data-testid="knowledge-legend-branch">
            <LegendMark>
              <span
                className="inline-block size-2 shrink-0 rounded-full"
                style={{ background: branch.color }}
                aria-hidden
              />
            </LegendMark>
            <KnowledgeTooltip label={branch.name}>
              <Txt as="span" variant="meta" tone="muted" truncate className="pointer-events-auto max-w-40">
                {branches.length > 1
                  ? `Under ${branch.name}`
                  : branch.scope
                    ? 'Under parent scope'
                    : 'Under parent page'}
              </Txt>
            </KnowledgeTooltip>
          </li>
        ))}
        {branches.length > LEGEND_BRANCH_CAP ? (
          <li className="pl-6">
            <Txt as="span" variant="meta" tone="muted">
              +{branches.length - LEGEND_BRANCH_CAP} more branches
            </Txt>
          </li>
        ) : null}
        {drawn.has('out') || drawn.has('in') ? (
          <>
            {drawn.has('out') ? (
              <li className="flex items-center gap-2" data-testid="knowledge-legend-out">
                <LegendMark>
                  <svg width="16" height="8" aria-hidden className="shrink-0">
                    <line x1="0" y1="4" x2="12" y2="4" stroke={LINK_EDGE_COLOR} strokeWidth="1" />
                    <polygon points="11,1 16,4 11,7" fill={LINK_EDGE_COLOR} />
                  </svg>
                </LegendMark>
                <Txt as="span" variant="meta" tone="muted">
                  Links out of the focused page
                </Txt>
              </li>
            ) : null}
            {drawn.has('in') ? (
              <li className="flex items-center gap-2" data-testid="knowledge-legend-in">
                <LegendMark>
                  <svg width="16" height="8" aria-hidden className="shrink-0">
                    <line
                      x1="0"
                      y1="4"
                      x2="12"
                      y2="4"
                      stroke="var(--chart-orange)"
                      strokeWidth="1"
                      strokeDasharray="3 2"
                    />
                    <polygon points="11,1 16,4 11,7" fill="var(--chart-orange)" />
                  </svg>
                </LegendMark>
                <Txt as="span" variant="meta" tone="muted">
                  Links into it
                </Txt>
              </li>
            ) : null}
          </>
        ) : null}
        {drawn.has('mention') ? (
          <li className="flex items-center gap-2" data-testid="knowledge-legend-mention">
            <LegendMark>
              <svg width="12" height="4" aria-hidden className="shrink-0">
                <line x1="0" y1="2" x2="12" y2="2" stroke={MENTION_EDGE_COLOR} strokeWidth="1.5" />
              </svg>
            </LegendMark>
            <Txt as="span" variant="meta" tone="muted">
              Mentioned in notes
            </Txt>
          </li>
        ) : null}
        {drawn.has('link') ? (
          <li className="flex items-center gap-2">
            <LegendMark>
              <svg width="16" height="8" aria-hidden className="shrink-0" data-testid="knowledge-legend-link">
                <line x1="0" y1="4" x2="12" y2="4" {...LINK_EDGE_STYLE} />
                <polygon points="11,1 16,4 11,7" fill={LINK_EDGE_COLOR} />
              </svg>
            </LegendMark>
            <Txt as="span" variant="meta" tone="muted">
              Linked in page body
            </Txt>
          </li>
        ) : null}
        {drawn.has('dot-parent') ? (
          <li className="flex items-center gap-2" data-testid="knowledge-legend-dot-parent">
            <LegendMark>
              <svg width="16" height="4" aria-hidden className="shrink-0">
                <line x1="0" y1="2" x2="16" y2="2" {...DOT_PARENT_EDGE_STYLE} strokeOpacity={0.5} />
              </svg>
            </LegendMark>
            <Txt as="span" variant="meta" tone="muted">
              Child page (dot)
            </Txt>
          </li>
        ) : null}
        {drawn.has('up') ? (
          <li className="flex items-center gap-2" data-testid="knowledge-legend-up">
            <LegendMark>
              <svg width="16" height="8" aria-hidden className="shrink-0">
                <line x1="0" y1="4" x2="12" y2="4" {...UP_EDGE_STYLE} />
                <polygon points="9,1 15,4 9,7" fill={UP_EDGE_COLOR} />
              </svg>
            </LegendMark>
            <Txt as="span" variant="meta" tone="muted">
              Parent of the focused page
            </Txt>
          </li>
        ) : null}
        {drawn.has('parent') ? (
          <li className="flex items-center gap-2">
            <LegendMark>
              <svg width="16" height="8" aria-hidden className="shrink-0" data-testid="knowledge-legend-parent-arrow">
                <line x1="0" y1="4" x2="14" y2="4" {...PARENT_EDGE_STYLE} strokeDasharray="3 2" />
                <polyline
                  points="10,1 14,4 10,7"
                  fill="none"
                  stroke={PARENT_ARROW_COLOR}
                  strokeWidth="1.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </LegendMark>
            <Txt as="span" variant="meta" tone="muted">
              Parent → child
            </Txt>
          </li>
        ) : null}
        {counts ? (
          <li className="flex items-center gap-2" data-testid="knowledge-legend-link-counts">
            <Txt as="span" variant="meta" style={{ color: 'var(--chart-orange)' }}>
              →4
            </Txt>
            <Txt as="span" variant="meta" style={{ color: LINK_EDGE_COLOR }}>
              14→
            </Txt>
            <Txt as="span" variant="meta" tone="muted">
              Links in, links out (not drawn)
            </Txt>
          </li>
        ) : null}
        {drawn.has('grant') ? (
          <li className="flex items-center gap-2">
            <LegendMark>
              <svg width="16" height="8" aria-hidden className="shrink-0" data-testid="knowledge-legend-grant">
                <line x1="0" y1="4" x2="12" y2="4" {...GRANT_EDGE_STYLE} strokeDasharray="4 2 1 2" strokeWidth="1.25" />
                <polygon points="11,1 16,4 11,7" fill={GRANT_EDGE_COLOR} />
              </svg>
            </LegendMark>
            <Txt as="span" variant="meta" tone="muted">
              Grants access (hover for role)
            </Txt>
          </li>
        ) : null}
        {drawn.has('denial') ? (
          <li className="flex items-center gap-2">
            <LegendMark>
              <svg width="16" height="8" aria-hidden className="shrink-0" data-testid="knowledge-legend-denial">
                <line x1="0" y1="4" x2="14" y2="4" {...DENIAL_EDGE_STYLE} strokeDasharray="2 2" strokeWidth="1.25" />
                <line x1="14.5" y1="0" x2="14.5" y2="8" stroke={DENIAL_EDGE_COLOR} strokeWidth="2" />
              </svg>
            </LegendMark>
            <Txt as="span" variant="meta" tone="muted">
              No access (a none rule)
            </Txt>
          </li>
        ) : null}
        {pins ? (
          <li className="flex items-center gap-2" data-testid="knowledge-legend-pinned">
            <LegendMark>
              <span className="flex size-3 shrink-0 items-center justify-center rounded-full bg-badge-amber-strong text-badge-amber-foreground [&>svg]:size-2">
                <IconPin />
              </span>
            </LegendMark>
            <Txt as="span" variant="meta" tone="muted">
              Pinned
            </Txt>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

// React Flow's default tells a screen reader that Delete removes the node and arrows move it; this graph
// does neither.
const NODE_KEYBOARD_HINT = 'Press Enter or Space to activate it.';
const GRAPH_ARIA_LABELS = {
  'node.a11yDescription.default': NODE_KEYBOARD_HINT,
  'node.a11yDescription.keyboardDisabled': NODE_KEYBOARD_HINT,
  // Lines are out of the tab order, so nothing is described as reachable on them.
  'edge.a11yDescription.default': '',
};

/** How far the pointer may move between press and release and still count as a click, not a pan. */
const CLICK_SLOP_PX = 4;
/** Marks the nodes and lines that stay lit while the rest of the graph fades (see knowledge.css). */
const NEIGHBOUR_CLASS = 'knowledge-neighbour';

/**
 * The same edge objects while their content is unchanged. Pointing at a page changes the style of the
 * few lines touching it; handing React Flow fresh objects for every line would redraw them all.
 */
function useStableEdges<E extends Edge>(edges: E[]): E[] {
  const seen = useRef(new Map<string, { sig: string; edge: E }>());
  return useMemo(() => {
    const next = new Map<string, { sig: string; edge: E }>();
    const result = edges.map(edge => {
      const sig = JSON.stringify(edge);
      const before = seen.current.get(edge.id);
      const entry = before && before.sig === sig ? before : { sig, edge };
      next.set(edge.id, entry);
      return entry.edge;
    });
    seen.current = next;
    return result;
  }, [edges]);
}

/** The focused page's circle is this much larger than its neighbours'. */
const FOCUSED_SCALE = 1.2;
/** Pages in other branches that the focus links to draw a little smaller than its own neighbours. */
const LINK_END_SCALE = 0.8;
/** Most branch colours the legend names; the rest are counted. */
const LEGEND_BRANCH_CAP = 4;
/** Most links a hovered page draws that aren't drawn already. */
const HOVER_LINK_CAP = 40;
/** Rows an open timeline card makes room for in the layout; the host pages five items at a time. */
const TIMELINE_CARD_ROWS = 5;

export interface KnowledgePageGraphProps {
  pages: KnowledgePagePayload[];
  /** Mention and body-link edges between pages; parent edges are derived from `pages`. */
  edges: KnowledgePageEdge[];
  pinnedIds?: readonly string[];
  /** Access grants between scopes, drawn from each principal scope to the scope it reaches. */
  grants?: readonly KnowledgeScopeGrantPayload[];
  /** `none` rules, drawn from each denied principal scope to the scope it is kept out of. */
  denials?: readonly KnowledgeScopeDenialPayload[];
  selectedPageId?: string | null;
  /** The page the layout centres on when none is selected, drawn like a focused page without the ring. */
  centerId?: string | null;
  /** Per page, links into and out of it that the graph doesn't draw; shown as `→in out→` on full circles. */
  hiddenLinks?: ReadonlyMap<string, { in: number; out: number }>;
  /** Every link between pages, drawn or not: hovering a page draws its own, and tooltips count them. */
  knownLinks?: readonly KnowledgePageEdge[];
  /** Pages the focus links to or from that the hierarchy doesn't reach: drawn close around the focus. */
  nearIds?: ReadonlySet<string>;
  /** False while the pages the selected page needs are loading: the graph keeps its last layout until they are in. */
  settled?: boolean;
  insets?: PaneInsets;
  /** Scroll pans by default. Set to false to use scroll to zoom. */
  panOnScroll?: boolean;
  collapsibleLegend?: boolean;
  /** Exact links into and out of pages, from the store; they replace the counts taken from `knownLinks`. */
  exactLinkCounts?: ReadonlyMap<string, { in: number; out: number }>;
  /** Links fetched for the page under the pointer: drawn on hover, never counted or laid out. */
  fetchedLinks?: readonly KnowledgePageEdge[];
  /** The page under the pointer, or null: a host can fetch that page's links. */
  onHover?: (pageId: string | null) => void;
  /** Write each dot's total of links in and out inside it. */
  showCounts?: boolean;
  /** The pointer rests on a dot or stand-in: a host can load what it stands for. */
  onPreview?: (page: KnowledgePagePayload) => void;
  /** A page that wasn't selected was clicked, tapped, or activated with Enter or Space: select it. */
  onSelect: (page: KnowledgePagePayload) => void;
  /** The already-selected page was clicked, tapped, or activated again: open it. Without it, that only reselects. */
  onOpen?: (page: KnowledgePagePayload) => void;
  /** Empty canvas was clicked without moving the pointer (a pan doesn't count): clear the selection. */
  onClearSelection?: () => void;
  /** A mention line was clicked: notes on `source` mention `target`. `point` is where, in the graph's own box. */
  onMentionSelect?: (mention: {
    source: KnowledgePagePayload;
    target: KnowledgePagePayload;
    point: { x: number; y: number };
    /** The graph's own size, so a popup can open on whichever side of `point` has room. */
    pane: { width: number; height: number };
  }) => void;
  /**
   * The selected timeline's items and their links, one page at a time. While its `pageId` is the selected
   * page, that timeline opens in place as a card, with a line from each row to the page at the other end.
   */
  timeline?: KnowledgeTimelineCardData;
  /** Newer on the open timeline card was pressed. */
  onTimelineNewer?: () => void;
  /** Older on the open timeline card was pressed. */
  onTimelineOlder?: () => void;
  /** A row of the open timeline card, or a tag naming an item on another timeline, was clicked. */
  onOpenItem?: (pageId: string, itemId: string) => void;
}

/**
 * The schema-4 Knowledge page graph: scopes and pages as circles sized by how often they are mentioned,
 * parent links as faint edges and mentions as solid ones. The first layout is deterministic for the same pages; later updates start from where pages already sit.
 */
export function KnowledgePageGraph(props: KnowledgePageGraphProps) {
  const { settled = true } = props;
  // While the pages a new focus needs are still loading, the graph keeps showing what it had: laying out
  // the new focus on old data would animate to the wrong place and then jump when the data landed. The
  // views change once, from the old layout to the new, when the data is in.
  const held = useRef(props);
  // A request that never answers must not pin the graph to the old view: past a deadline it draws what it has.
  const [released, setReleased] = useState(false);
  const holding = !settled && !released;
  if (!holding) held.current = props;
  const shown = !holding
    ? props
    : {
        ...props,
        pages: held.current.pages,
        edges: held.current.edges,
        pinnedIds: held.current.pinnedIds,
        grants: held.current.grants,
        denials: held.current.denials,
        selectedPageId: held.current.selectedPageId,
        centerId: held.current.centerId,
        hiddenLinks: held.current.hiddenLinks,
        knownLinks: held.current.knownLinks,
        nearIds: held.current.nearIds,
      };
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (settled) {
      setSlow(false);
      setReleased(false);
      return;
    }
    const hint = setTimeout(() => setSlow(true), LOADING_HINT_DELAY_MS);
    const deadline = setTimeout(() => setReleased(true), LOADING_RELEASE_MS);
    return () => {
      clearTimeout(hint);
      clearTimeout(deadline);
    };
  }, [settled, props.selectedPageId]);
  return (
    <ReactFlowProvider>
      <KnowledgePageGraphInner {...shown} />
      {slow && holding ? (
        <p
          role="status"
          data-testid="knowledge-graph-loading"
          className="pointer-events-none absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded border border-border bg-card px-3 py-1 text-body-sm text-muted-foreground shadow-overlay"
        >
          Loading pages…
        </p>
      ) : null}
    </ReactFlowProvider>
  );
}

function KnowledgePageGraphInner({
  pages,
  edges,
  pinnedIds = [],
  grants,
  denials,
  selectedPageId,
  centerId,
  hiddenLinks,
  knownLinks,
  nearIds,
  exactLinkCounts,
  fetchedLinks,
  onHover,
  showCounts,
  onPreview,
  onSelect,
  onOpen,
  onClearSelection,
  onMentionSelect,
  timeline,
  onTimelineNewer,
  onTimelineOlder,
  onOpenItem,
  insets = NO_PANE_INSETS,
  panOnScroll = true,
  collapsibleLegend,
}: KnowledgePageGraphProps) {
  // Grants and none rules add placeholder circles for declared principals with no scope page yet, and their own lines.
  const { graphPages, allEdges } = useMemo(() => {
    const granted = grantGraph(pages, grants, denials);
    const withPlaceholders = granted.placeholders.length ? [...pages, ...granted.placeholders] : pages;
    return { graphPages: withPlaceholders, allEdges: [...pageGraphEdges(pages, edges), ...granted.edges] };
  }, [pages, edges, grants, denials]);
  // The selected timeline opens as a card when the host passes its items. Its id and the room it takes in
  // the layout are kept apart from the items, so paging Newer or Older never moves the pages around it.
  const openTimelineId =
    timeline &&
    timeline.pageId === selectedPageId &&
    graphPages.some(page => page.id === timeline.pageId && !page.isScope && !!page.sequence)
      ? timeline.pageId
      : null;
  const openTimelineRows = timeline?.items.length ?? 0;
  const openTimeline = useMemo(
    () =>
      openTimelineId
        ? {
            id: openTimelineId,
            layoutSize: Math.max(
              TIMELINE_CARD_WIDTH,
              timelineCardHeight(Math.max(openTimelineRows, TIMELINE_CARD_ROWS)),
            ),
          }
        : null,
    [openTimelineId, openTimelineRows],
  );
  const linkSource = knownLinks ?? edges;
  // Counts size the dots, so they feed the layout: they come from what is loaded and the store's counts,
  // never from links fetched for a hover, or every hover would lay the whole graph out again.
  const linkCounts = useMemo(() => {
    const counts = new Map<string, { in: number; out: number }>();
    const pairs = new Set<string>();
    for (const edge of linkSource) {
      if (edge.kind !== 'mention' && edge.kind !== 'link') continue;
      if (edge.source === edge.target || pairs.has(`${edge.source}\u0000${edge.target}`)) continue;
      pairs.add(`${edge.source}\u0000${edge.target}`);
      const out = counts.get(edge.source) ?? { in: 0, out: 0 };
      out.out++;
      counts.set(edge.source, out);
      const into = counts.get(edge.target) ?? { in: 0, out: 0 };
      into.in++;
      counts.set(edge.target, into);
    }
    // Counts from the store cover pages whose links go to pages that were never loaded.
    for (const [id, exact] of exactLinkCounts ?? []) counts.set(id, exact);
    return counts;
  }, [linkSource, exactLinkCounts]);
  // Page id -> its links, built once when links load; a hover is a lookup, not a scan of every link.
  const hoverLinks = useMemo(() => {
    const touching = new Map<string, KnowledgePageEdge[]>();
    const add = (id: string, edge: KnowledgePageEdge) => {
      const list = touching.get(id);
      if (list) list.push(edge);
      else touching.set(id, [edge]);
    };
    for (const edge of [...linkSource, ...(fetchedLinks ?? [])]) {
      if (edge.kind !== 'mention' && edge.kind !== 'link') continue;
      add(edge.source, edge);
      if (edge.target !== edge.source) add(edge.target, edge);
    }
    return touching;
  }, [linkSource, fetchedLinks]);
  // The focused page sits at the centre with its parent and children around it as full circles; pages
  // farther out are dots on outer rings, inside their branch's slice. A last overlap pass is the only force.
  const laidOut = useMemo(() => {
    const shape = graphShape(graphPages, selectedPageId ?? centerId ?? null, nearIds);
    const colors = branchColors(graphPages, shape);
    const flow = toPageFlow(graphPages, allEdges);
    for (const node of flow.nodes) {
      // With counts on, only a dot that has a count grows to fit it; the rest stay small, so linked pages stand out.
      if (shape.form.get(node.id) === 'dot') {
        const links = linkCounts.get(node.id);
        const counted = showCounts && !isChildPlaceholder(node.data.page) && !!links && links.in + links.out > 0;
        node.data.size = counted ? KNOWLEDGE_COUNTED_DOT_SIZE : KNOWLEDGE_DOT_SIZE;
      } else if (node.id === shape.center) node.data.size = Math.round(node.data.size * FOCUSED_SCALE);
      // Circles at one level share a size, scopes included, so the ring reads evenly.
      else node.data.size = Math.round(KNOWLEDGE_PAGE_SIZE * (shape.linked.has(node.id) ? LINK_END_SCALE : 1));
    }
    // A page with dozens of children draws them smaller, so the ring stays a size that can be read and fitted.
    const ring = flow.nodes.filter(node => shape.depth.get(node.id) === 1 && shape.form.get(node.id) === 'full');
    const crowd = crowdScale(ring.length);
    if (crowd < 1) for (const node of ring) node.data.size = Math.round(node.data.size * crowd);
    // An open timeline card takes the room of a circle as wide as the card, so pages around it keep clear.
    const card = openTimeline ? flow.nodes.find(node => node.id === openTimeline.id) : undefined;
    if (card && openTimeline) card.data.size = openTimeline.layoutSize;
    const sizes = new Map(flow.nodes.map(node => [node.id, node.data.size]));
    const radial = radialLayout(graphPages, shape, page => sizes.get(page.id) ?? KNOWLEDGE_DOT_SIZE, nearIds);
    const positions = runLayout(
      flow.nodes.map(node => ({
        id: node.id,
        size: node.data.size,
        padding: shape.form.get(node.id) === 'dot' ? 4 : 24,
        initial: radial.get(node.id),
      })),
      [],
      { ticks: 0 },
    );
    return { nodes: flow.nodes, edges: flow.edges, positions, shape, colors };
  }, [graphPages, allEdges, selectedPageId, centerId, linkCounts, showCounts, nearIds, openTimeline]);
  const pageById = useMemo(() => new Map(graphPages.map(page => [page.id, page])), [graphPages]);
  // The page above whatever the graph is centred on, if it is drawn.
  const focusParentId = useMemo(() => {
    const parentId = laidOut.shape.center ? pageById.get(laidOut.shape.center)?.parentId : undefined;
    return parentId && laidOut.positions.has(parentId) ? parentId : null;
  }, [laidOut, pageById]);
  const drawnLevels = useMemo(() => {
    const kinds = new Set<GraphLevel>();
    for (const [id, level] of laidOut.shape.level) if (laidOut.shape.form.get(id) === 'full') kinds.add(level);
    return [...kinds];
  }, [laidOut]);
  // Each dot takes its branch's colour; the legend says which circle each colour hangs under.
  const dotBranches = useMemo(() => {
    const seen = new Map<string, LegendBranch>();
    for (const node of laidOut.nodes) {
      if (laidOut.shape.form.get(node.id) !== 'dot' || isChildPlaceholder(node.data.page)) continue;
      const branch = laidOut.shape.branch.get(node.id);
      const color = branch ? laidOut.colors.get(branch) : undefined;
      const owner = branch ? pageById.get(branch) : undefined;
      if (branch && color && owner && !seen.has(branch))
        seen.set(branch, { id: branch, name: owner.displayLabel ?? scopeTitle(owner), color, scope: !!owner.isScope });
    }
    return [...seen.values()];
  }, [laidOut, pageById]);

  const pinned = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  // Pages with children none of which is drawn yet (stand-ins don't count) carry their child count.
  // A circle counts its children whenever some of them are not drawn, as the tree does, so a parent
  // with 281 pages says so even with its first few laid around it.
  const childrenUndrawn = useMemo(() => {
    const drawn = new Map<string, number>();
    for (const page of graphPages) {
      if (page.parentId && !isChildPlaceholder(page) && !isRestCircle(page))
        drawn.set(page.parentId, (drawn.get(page.parentId) ?? 0) + 1);
    }
    return new Set(
      graphPages
        .filter(
          page =>
            !isScopeGroup(page) &&
            !isRestCircle(page) &&
            (page.childCountCapped || (page.childCount ?? 0) > (drawn.get(page.id) ?? 0)),
        )
        .map(page => page.id),
    );
  }, [graphPages]);
  // The page under the pointer, if any: its own lines show and the rest of the graph fades.
  // The page under the pointer, else the one keyboard focus is on. Each is cleared only by its own events, so
  // a blur never wipes a pointer hover and a pointer leaving never wipes a focused node's information.
  const [pointerId, setPointerId] = useState<string | null>(null);
  const [keyboardId, setKeyboardId] = useState<string | null>(null);
  // A node that is no longer drawn never sends its mouse leave or blur.
  const isDrawn = (id: string) => laidOut.nodes.some(node => node.id === id);
  if (pointerId && !isDrawn(pointerId)) setPointerId(null);
  if (keyboardId && !isDrawn(keyboardId)) setKeyboardId(null);
  const hoveredId = pointerId ?? keyboardId;
  useEffect(() => onHover?.(hoveredId), [hoveredId, onHover]);
  // The open card's item whose lines stand out: the row or line under the mouse, else the row last tapped.
  const [pointedItemId, setPointedItemId] = useState<string | null>(null);
  const [tappedItemId, setTappedItemId] = useState<string | null>(null);
  const shownItems = timeline ? `${timeline.pageId}:${timeline.items.map(item => item.id).join(',')}` : '';
  useEffect(() => {
    setPointedItemId(null);
    setTappedItemId(null);
  }, [shownItems]);
  // A hovered page's links to pages that are drawn but whose lines aren't, up to a cap.
  const hoverExtra = useMemo(() => {
    if (!hoveredId) return [];
    const drawnIds = new Set(laidOut.nodes.map(node => node.id));
    const have = new Set(laidOut.edges.map(edge => edge.id));
    const extra: PageFlowEdge[] = [];
    for (const edge of hoverLinks.get(hoveredId) ?? []) {
      const id = `${edge.kind}:${edge.source}->${edge.target}`;
      if (have.has(id) || !drawnIds.has(edge.source) || !drawnIds.has(edge.target)) continue;
      have.add(id);
      extra.push({ id, source: edge.source, target: edge.target, data: { kind: edge.kind, count: edge.count ?? 1 } });
      if (extra.length >= HOVER_LINK_CAP) break;
    }
    return extra;
  }, [hoveredId, hoverLinks, laidOut]);
  // Of the hovered page's links, those with no line drawn: the other end is off screen, or past the cap.
  const hoveredNotShown = useMemo(() => {
    const total = hoveredId ? linkCounts.get(hoveredId) : undefined;
    if (!hoveredId || !total) return 0;
    const pairs = new Set<string>();
    for (const edge of [...laidOut.edges, ...hoverExtra]) {
      const kind = edge.data?.kind;
      if ((kind !== 'mention' && kind !== 'link') || (edge.source !== hoveredId && edge.target !== hoveredId)) continue;
      pairs.add(`${edge.source}\u0000${edge.target}`);
    }
    return Math.max(0, total.in + total.out - pairs.size);
  }, [hoveredId, linkCounts, laidOut, hoverExtra]);
  const emphasisId = hoveredId && laidOut.positions.has(hoveredId) ? hoveredId : (selectedPageId ?? null);
  // With a page selected or hovered, everything more than one line away fades so its neighbourhood reads at a glance.
  const pageNeighbours = useMemo(
    () =>
      emphasisId && laidOut.positions.has(emphasisId)
        ? pageNeighbourIds(emphasisId, [
            ...allEdges,
            ...hoverExtra.map(edge => ({ kind: edge.data?.kind ?? 'link', source: edge.source, target: edge.target })),
          ] as KnowledgePageEdge[])
        : null,
    [emphasisId, laidOut, allEdges, hoverExtra],
  );
  // The open timeline card's lines: one per item link whose other end is drawn, from the item's row to that
  // page, or to a tag naming the item on another timeline. Links to pages the graph doesn't draw are counted
  // on their row instead. Links between two items of the open timeline itself draw nothing.
  const itemView = useMemo(() => {
    const hidden = new Map<string, number>();
    const counts = new Map<string, KnowledgeTimelineRowLinks>();
    const tags = new Map<string, ItemTagData & { slot: number }>();
    const lines: Array<{
      id: string;
      itemId: string;
      row: number;
      direction: 'in' | 'out';
      pageId: string;
      end: string;
      count: number;
    }> = [];
    if (!openTimeline || !timeline) return { hidden, counts, tags, lines };
    const rows = new Map(timeline.items.map((item, index) => [item.id, index]));
    const tagsPerPage = new Map<string, number>();
    for (const { itemId, direction } of timeline.moreLinks ?? []) {
      if (!rows.has(itemId)) continue;
      const count = counts.get(itemId) ?? { in: 0, out: 0 };
      count[direction === 'in' ? 'inMore' : 'outMore'] = true;
      counts.set(itemId, count);
    }
    for (const link of timeline.links) {
      const row = rows.get(link.itemId);
      if (row === undefined) continue;
      const count = counts.get(link.itemId) ?? { in: 0, out: 0 };
      count[link.direction] += link.count;
      counts.set(link.itemId, count);
      if (link.pageId === openTimeline.id) continue;
      if (!laidOut.positions.has(link.pageId)) {
        hidden.set(link.itemId, (hidden.get(link.itemId) ?? 0) + 1);
        continue;
      }
      let end = link.pageId;
      // A tag only beside a full circle; a dot is too small to carry one, so the line ends on the dot.
      if (link.endItemId && laidOut.shape.form.get(link.pageId) === 'full') {
        end = `item-tag:${link.pageId}:${link.endItemId}`;
        if (!tags.has(end)) {
          const slot = tagsPerPage.get(link.pageId) ?? 0;
          tagsPerPage.set(link.pageId, slot + 1);
          tags.set(end, { pageId: link.pageId, itemId: link.endItemId, title: link.endTitle ?? 'Untitled item', slot });
        }
      }
      lines.push({
        id: `item:${link.direction}:${link.itemId}:${link.pageId}:${link.endItemId ?? ''}`,
        itemId: link.itemId,
        row,
        direction: link.direction,
        pageId: link.pageId,
        end,
        count: link.count,
      });
    }
    return { hidden, counts, tags, lines };
  }, [openTimeline, timeline, laidOut]);
  // With the open timeline in emphasis, the pages and tags its rows link to are its neighbourhood too.
  const activeItemId = useMemo(() => {
    const id = pointedItemId ?? tappedItemId;
    return id && openTimeline && itemView.lines.some(line => line.itemId === id) ? id : null;
  }, [pointedItemId, tappedItemId, openTimeline, itemView]);
  const neighbours = useMemo(() => {
    // One item in focus: only its card, its lines and the pages and tags they reach stay bright.
    if (activeItemId && openTimeline) {
      const near = new Set([openTimeline.id]);
      for (const line of itemView.lines) if (line.itemId === activeItemId) near.add(line.end);
      return near;
    }
    if (!pageNeighbours || !openTimeline || emphasisId !== openTimeline.id || itemView.lines.length === 0)
      return pageNeighbours;
    const near = new Set(pageNeighbours);
    for (const line of itemView.lines) near.add(line.end);
    return near;
  }, [pageNeighbours, openTimeline, emphasisId, itemView, activeItemId]);
  // Where each item tag sits: stacked under its timeline's circle, clear of the circle and of the stacked
  // copies drawn up and to its right.
  const tagBoxes = useMemo(() => {
    const boxes = new Map<string, { x: number; y: number }>();
    for (const [id, tag] of itemView.tags) {
      const center = laidOut.positions.get(tag.pageId) ?? { x: 0, y: 0 };
      const r = (laidOut.nodes.find(node => node.id === tag.pageId)?.data.size ?? 0) / 2;
      boxes.set(id, {
        x: center.x - ITEM_TAG_WIDTH / 2,
        y: center.y + r + ITEM_TAG_GAP * 2 + tag.slot * (ITEM_TAG_HEIGHT + ITEM_TAG_GAP),
      });
    }
    return boxes;
  }, [itemView, laidOut]);
  // Each circle's size is known from the layout, so hand it to React Flow as the node's fixed size. Left to
  // React Flow's own DOM measurement, a production Studio sometimes never got one and every node stayed
  // `visibility: hidden`.
  const nodes = useMemo(
    () =>
      laidOut.nodes.map(node => {
        const center = laidOut.positions.get(node.id) ?? { x: 0, y: 0 };
        const data: PageNodeData = {
          ...node.data,
          selected: node.id === selectedPageId,
          pinned: pinned.has(node.id),
          form: laidOut.shape.form.get(node.id) ?? 'full',
          color: laidOut.colors.get(laidOut.shape.branch.get(node.id) ?? ''),
          badge: childrenUndrawn.has(node.id) ? childCountLabel(node.data.page) : undefined,
          path: pagePath(node.data.page, pageById),
          hiddenLinks: laidOut.shape.form.get(node.id) === 'full' ? hiddenLinks?.get(node.id) : undefined,
          ref: pageRef(node.data.page, pageById),
          links: linkCounts.get(node.id),
          showCount: showCounts,
          level: laidOut.shape.form.get(node.id) === 'full' ? laidOut.shape.level.get(node.id) : undefined,
          isParent: node.id === focusParentId,
          far: laidOut.shape.linked.has(node.id) || undefined,
        };
        return {
          ...node,
          width: node.data.size,
          height: node.data.size,
          // Declared handles (where the hidden ones sit in PageNodeComponent) let lines draw without React
          // Flow measuring the node in the DOM, for the same reason as the fixed size above.
          handles: [
            { type: 'target' as const, position: Position.Top, x: node.data.size / 2, y: 0, width: 1, height: 1 },
            {
              type: 'source' as const,
              position: Position.Bottom,
              x: node.data.size / 2,
              y: node.data.size,
              width: 1,
              height: 1,
            },
          ],
          position: { x: center.x - node.data.size / 2, y: center.y - node.data.size / 2 },
          data,
          // The hover card is pointer-only; the node itself carries what it says for keyboard and screen readers.
          ariaLabel: nodeLabel(data),
          ariaRole: 'button' as const,
        };
      }),
    [laidOut, selectedPageId, pinned, childrenUndrawn, pageById, hiddenLinks, linkCounts, showCounts, focusParentId],
  );
  // Lines from the open card's rows: green out of the item, orange and dashed into it, as for the selected page.
  // Each line runs from its row's dot on the card's outline to a dot just outside the page or tag it reaches.
  const itemEdges = useMemo(() => {
    if (!openTimeline || !timeline) return [];
    const center = laidOut.positions.get(openTimeline.id) ?? { x: 0, y: 0 };
    const top = center.y - timelineCardHeight(timeline.items.length) / 2;
    const sizes = new Map(laidOut.nodes.map(node => [node.id, node.data.size]));
    // A row's dot is centred on the card's outline.
    const rowOut = TIMELINE_CARD_WIDTH / 2 - TIMELINE_CARD_BORDER / 2;
    const placed = itemView.lines.map(line => {
      const tag = tagBoxes.get(line.end);
      const endCenter = tag
        ? { x: tag.x + ITEM_TAG_WIDTH / 2, y: tag.y + ITEM_TAG_HEIGHT / 2 }
        : (laidOut.positions.get(line.end) ?? center);
      const left = endCenter.x < center.x;
      const row = { x: center.x + (left ? -1 : 1) * rowOut, y: top + timelineCardRowY(line.row) };
      return { line, tag, endCenter, left, row };
    });
    // Lines that reach the same page the same way share one dot there, facing the rows they come from. When
    // lines reach it both ways, the two dots sit side by side so neither hides the other.
    const groups = new Map<string, typeof placed>();
    for (const one of placed) {
      const key = `${one.line.end}:${one.line.direction}`;
      groups.set(key, [...(groups.get(key) ?? []), one]);
    }
    const apart = TIMELINE_PORT_SIZE / 2 + TIMELINE_PORT_RING + 1;
    const ends = new Map<string, { x: number; y: number }>();
    for (const [key, group] of groups) {
      const first = group[0];
      if (!first) continue;
      const { line, tag, endCenter, left } = first;
      const twoWay = groups.has(`${line.end}:${line.direction === 'out' ? 'in' : 'out'}`);
      const shift = twoWay ? (line.direction === 'out' ? -apart : apart) : 0;
      if (tag) {
        ends.set(key, { x: tag.x + (left ? ITEM_TAG_WIDTH + PORT_REACH : -PORT_REACH), y: endCenter.y + shift });
        continue;
      }
      const toward = {
        x: group.reduce((sum, one) => sum + one.row.x, 0) / group.length - endCenter.x,
        y: group.reduce((sum, one) => sum + one.row.y, 0) / group.length - endCenter.y,
      };
      const out = (sizes.get(line.end) ?? 0) / 2 + PORT_REACH;
      const angle = Math.atan2(toward.y, toward.x) + shift / out;
      ends.set(key, { x: endCenter.x + Math.cos(angle) * out, y: endCenter.y + Math.sin(angle) * out });
    }
    return placed.map(({ line, left, row }): Edge<ItemEdgeData> => {
      const end = ends.get(`${line.end}:${line.direction}`) ?? row;
      return {
        id: line.id,
        source: openTimeline.id,
        target: line.end,
        type: 'item',
        data: {
          kind: 'item',
          direction: line.direction,
          count: line.count,
          itemId: line.itemId,
          side: left ? 'left' : 'right',
          row,
          end,
        },
        style: { ...DIRECTION_EDGE_STYLE[line.direction], strokeWidth: ITEM_LINE_WIDTH },
        markerEnd: ITEM_ARROW[line.direction],
      };
    });
  }, [openTimeline, timeline, laidOut, itemView, tagBoxes]);
  // Each row with lines gets a port dot where they leave the card, so a line reads as that row's own.
  const ports = useMemo(() => {
    const byItem = new Map<string, { left?: KnowledgeTimelineCardPort; right?: KnowledgeTimelineCardPort }>();
    for (const edge of itemEdges) {
      if (!edge.data) continue;
      const { itemId, side, direction } = edge.data;
      const sides = byItem.get(itemId) ?? {};
      const had = sides[side];
      sides[side] = had && had !== direction ? 'both' : direction;
      byItem.set(itemId, sides);
    }
    return byItem;
  }, [itemEdges]);
  // The open timeline draws as its card, centred where its circle would sit; item tags sit beside the
  // timelines their links end on.
  const openItem = useCallback(
    (itemId: string) => {
      setTappedItemId(itemId);
      if (timeline) onOpenItem?.(timeline.pageId, itemId);
    },
    [timeline, onOpenItem],
  );
  const cardNodes = useMemo(() => {
    if (!openTimeline || !timeline) return nodes;
    const width = TIMELINE_CARD_WIDTH;
    const height = timelineCardHeight(timeline.items.length);
    const withCard = nodes.map(node => {
      if (node.id !== openTimeline.id) return node;
      const center = laidOut.positions.get(node.id) ?? { x: 0, y: 0 };
      return {
        ...node,
        type: 'timeline',
        // The card holds its own item and paging buttons, which a button role would hide.
        ariaRole: 'group' as const,
        width,
        height,
        handles: [
          { type: 'target' as const, position: Position.Top, x: width / 2, y: 0, width: 1, height: 1 },
          { type: 'source' as const, position: Position.Bottom, x: width / 2, y: height, width: 1, height: 1 },
        ],
        position: { x: center.x - width / 2, y: center.y - height / 2 },
        data: {
          ...node.data,
          card: timeline,
          hiddenItemLinks: itemView.hidden,
          itemLinkCounts: itemView.counts,
          onNewer: onTimelineNewer,
          onOlder: onTimelineOlder,
          onOpenItem: openItem,
          ports,
          activeItemId,
          onPointItem: setPointedItemId,
          onTapItem: setTappedItemId,
        },
      };
    });
    const tagNodes = [...itemView.tags].flatMap(([id, tag]) => {
      const owner = nodes.find(node => node.id === tag.pageId);
      const box = tagBoxes.get(id);
      if (!owner || !box) return [];
      return [
        {
          ...owner,
          id,
          type: 'itemTag',
          ariaLabel: tag.title,
          width: ITEM_TAG_WIDTH,
          height: ITEM_TAG_HEIGHT,
          handles: [
            { type: 'target' as const, position: Position.Left, x: 0, y: ITEM_TAG_HEIGHT / 2, width: 1, height: 1 },
            {
              type: 'source' as const,
              position: Position.Right,
              x: ITEM_TAG_WIDTH,
              y: ITEM_TAG_HEIGHT / 2,
              width: 1,
              height: 1,
            },
          ],
          position: box,
          data: { ...owner.data, selected: false, pageId: tag.pageId, itemId: tag.itemId, title: tag.title },
        },
      ];
    });
    return [...withCard, ...tagNodes];
  }, [
    nodes,
    openTimeline,
    timeline,
    laidOut,
    itemView,
    tagBoxes,
    onTimelineNewer,
    onTimelineOlder,
    openItem,
    ports,
    activeItemId,
  ]);
  const { flowEdges: builtEdges, drawnEdgeStyles } = useMemo(() => {
    const drawn = new Set<EdgeStyleKey>();
    const sizes = new Map(laidOut.nodes.map(node => [node.id, node.data.size]));
    const cardShownId = openTimeline && timeline ? openTimeline.id : null;
    const card = cardShownId
      ? { width: TIMELINE_CARD_WIDTH, height: timelineCardHeight(timeline?.items.length ?? 0) }
      : null;
    const circle = (id: string): Circle => {
      const center = laidOut.positions.get(id) ?? { x: 0, y: 0 };
      if (card && id === cardShownId) return { ...center, r: 0, box: card };
      return { ...center, r: (sizes.get(id) ?? 0) / 2 };
    };
    // A page link the open card's item lines already draw the same way needs no line of its own beside
    // them. A note mention is another relation: it keeps its line, which opens the mentioning notes.
    const throughItems = new Set(cardShownId ? itemView.lines.map(line => `${line.direction}:${line.pageId}`) : []);
    const coveredByItems = (edge: { source: string; target: string; data?: { kind?: string } }) =>
      edge.data?.kind === 'link' &&
      ((edge.source === cardShownId && throughItems.has(`out:${edge.target}`)) ||
        (edge.target === cardShownId && throughItems.has(`in:${edge.source}`)));
    const flowEdges = [...laidOut.edges, ...hoverExtra]
      .filter(edge => !coveredByItems(edge))
      .map((edge): Edge<RimEdgeData> => {
        const mention = edge.data?.kind === 'mention';
        const grant = edge.data?.kind === 'grant';
        const denial = edge.data?.kind === 'denial';
        const link = edge.data?.kind === 'link';
        const toDot = laidOut.shape.form.get(edge.target) === 'dot';
        // A link touching the selected page reads by direction: out of it or into it.
        const direction =
          (mention || link) && emphasisId
            ? edge.source === emphasisId
              ? 'out'
              : edge.target === emphasisId
                ? 'in'
                : undefined
            : undefined;
        const up =
          !mention &&
          !grant &&
          !denial &&
          !link &&
          edge.source === focusParentId &&
          edge.target === laidOut.shape.center;
        drawn.add(
          direction ??
            (up
              ? 'up'
              : mention
                ? 'mention'
                : grant
                  ? 'grant'
                  : denial
                    ? 'denial'
                    : link
                      ? 'link'
                      : toDot
                        ? 'dot-parent'
                        : 'parent'),
        );
        return {
          ...edge,
          type: 'rim',
          data: {
            kind: edge.data?.kind ?? 'parent',
            count: edge.data?.count ?? 1,
            ...(edge.data?.role ? { role: edge.data.role } : {}),
            from: circle(edge.source),
            to: circle(edge.target),
          },
          // Into the focus is dashed: drawn over the solid way out, so the green shows between the dashes.
          ...(direction === 'in' ? { zIndex: 1 } : {}),
          ...(mention && onMentionSelect ? { className: 'cursor-pointer' } : {}),
          style: direction
            ? { ...DIRECTION_EDGE_STYLE[direction], strokeWidth: mention ? 1.5 : 1 }
            : mention
              ? { stroke: MENTION_EDGE_COLOR, strokeWidth: Math.min(1 + (edge.data?.count ?? 1) * 0.5, 3) }
              : up
                ? UP_EDGE_STYLE
                : grant
                  ? GRANT_EDGE_STYLE
                  : denial
                    ? DENIAL_EDGE_STYLE
                    : link
                      ? LINK_EDGE_STYLE
                      : toDot
                        ? DOT_PARENT_EDGE_STYLE
                        : PARENT_EDGE_STYLE,
          markerEnd: direction
            ? DIRECTION_ARROW[direction]
            : up
              ? UP_ARROW
              : mention
                ? { type: MarkerType.ArrowClosed, color: MENTION_EDGE_COLOR, width: 14, height: 14 }
                : grant
                  ? GRANT_ARROW
                  : denial
                    ? undefined
                    : link
                      ? LINK_ARROW
                      : toDot
                        ? undefined
                        : PARENT_ARROW,
        };
      });
    return { flowEdges, drawnEdgeStyles: drawn };
  }, [laidOut, hoverExtra, onMentionSelect, emphasisId, focusParentId, openTimeline, timeline, itemView]);
  const legendEdgeStyles = useMemo(() => {
    if (itemEdges.length === 0) return drawnEdgeStyles;
    const drawn = new Set(drawnEdgeStyles);
    for (const edge of itemEdges) if (edge.data) drawn.add(edge.data.direction);
    return drawn;
  }, [drawnEdgeStyles, itemEdges]);
  const allFlowEdges = useMemo(
    () => (itemEdges.length ? [...builtEdges, ...itemEdges] : builtEdges) as Edge<RimEdgeData | ItemEdgeData>[],
    [builtEdges, itemEdges],
  );
  const flowEdges = useStableEdges(allFlowEdges);
  // Dimming is CSS: the container says something is emphasised, and only the page's neighbourhood is
  // marked. Pointing at a page then changes a few nodes and lines, not all of them.
  const emphasisedNodes = useMemo(
    () =>
      cardNodes.map(node => {
        const near = neighbours?.has(node.id);
        const hovered = node.id === hoveredId && hoveredNotShown > 0;
        if (!near && !hovered) return node;
        return {
          ...node,
          ...(near ? { className: NEIGHBOUR_CLASS } : {}),
          ...(hovered ? withNotShown(node, hoveredNotShown) : {}),
        };
      }),
    [cardNodes, neighbours, hoveredId, hoveredNotShown],
  );
  const emphasisedEdges = useMemo(
    () =>
      neighbours
        ? flowEdges.map(edge =>
            (
              activeItemId
                ? edge.data?.kind === 'item' && edge.data.itemId === activeItemId
                : neighbours.has(edge.source) && neighbours.has(edge.target)
            )
              ? { ...edge, className: [edge.className, NEIGHBOUR_CLASS].filter(Boolean).join(' ') }
              : edge,
          )
        : flowEdges,
    [flowEdges, neighbours, activeItemId],
  );
  const pagesById = useMemo(() => new Map(pages.map(page => [page.id, page])), [pages]);
  const reactFlow = useReactFlow();
  const containerRef = useRef<HTMLDivElement>(null);
  const hasNodes = nodes.length > 0;

  // The view frames the selected page and its neighbours, or every page when nothing is selected. It is
  // computed from the layout's own positions and sizes rather than React Flow's `fitView`, which only
  // counts nodes it has measured in the DOM: in a production Studio it measured none, so the view never
  // moved. State is read through a ref so a refetch with the same selection never moves the view.
  // Pages that just left the view stay a moment, fading, so a refocus reads as a change and not a cut.
  const drawnNodes = useLeavingNodes(emphasisedNodes, prefersMotion());
  const linkedIds = laidOut.shape.linked;
  const paneStyle: PaneStyle = { '--knowledge-pane-left': `${insets.left}px` };
  const fitState = useRef({ nodes: cardNodes, selectedPageId, centerId, reactFlow, linkedIds, insets, itemView });
  fitState.current = { nodes: cardNodes, selectedPageId, centerId, reactFlow, linkedIds, insets, itemView };
  // Set when a fit found the pane 0×0, so the next non-zero size fits even if it matches the last one seen.
  const fitPending = useRef(false);
  // The pane and what is drawn, or null while the pane has no size (the next non-zero size fits).
  const paneAndNodes = () => {
    const container = containerRef.current;
    const width = container?.clientWidth ?? 0;
    const height = container?.clientHeight ?? 0;
    if (width === 0 || height === 0) {
      fitPending.current = true;
      return null;
    }
    fitPending.current = false;
    const { nodes: current, reactFlow: flow } = fitState.current;
    const bounds = graphBounds(current);
    return bounds ? { container, width, height, current, flow, bounds } : null;
  };
  // Fit view: every drawn node; with an outer ring of linked pages, below the readable floor so it all shows.
  const fit = useCallback((duration?: number) => {
    const view = paneAndNodes();
    if (!view) return;
    const { selectedPageId: selected, centerId: centre, linkedIds: linked, insets: covered } = fitState.current;
    const anchor = view.current.find(node => node.id === (selected ?? centre));
    const ring = !!selected && view.current.some(node => linked.has(node.id));
    const viewport = fitViewport({
      bounds: view.bounds,
      width: view.width,
      height: view.height,
      ring,
      anchor,
      insets: covered,
    });
    void view.flow.setViewport(viewport, duration ? { duration } : undefined);
  }, []);
  // The first view, once the graph has a size: everything drawn, with a margin, clear of the legend.
  const fitInitial = useCallback(() => {
    const view = paneAndNodes();
    if (!view) return;
    const box = view.container?.getBoundingClientRect();
    const legend = view.container?.querySelector('[aria-label="Legend"]')?.getBoundingClientRect();
    const viewport = fitAllViewport({
      bounds: view.bounds,
      nodes: view.current.map(node => ({
        x: node.position.x,
        y: node.position.y,
        width: node.width ?? 0,
        height: node.height ?? 0,
      })),
      width: view.width,
      height: view.height,
      legend: box && legend ? { right: legend.right - box.left + 8, bottom: legend.bottom - box.top + 8 } : undefined,
      insets: fitState.current.insets,
    });
    void view.flow.setViewport(viewport);
  }, []);

  // A refocus leaves the view exactly where the user put it, pan and zoom. Only when the newly focused page
  // would land outside the pane (or too close to its edge) does the view move, and then by just enough to
  // bring the page back in. A pane that merely changes size does the same. Fit view is the one control that
  // changes zoom.
  const nudgeToSelection = useCallback((duration?: number) => {
    const container = containerRef.current;
    const width = container?.clientWidth ?? 0;
    const height = container?.clientHeight ?? 0;
    const {
      nodes: current,
      selectedPageId: selected,
      centerId: centre,
      reactFlow: flow,
      insets,
      itemView: items,
    } = fitState.current;
    const anchor = current.find(node => node.id === (selected ?? centre));
    if (!anchor || width === 0 || height === 0) return;
    const covered = uncoveredInsets(width, insets);
    const top = uncoveredTopInset(height, insets.top);
    const bottom = uncoveredBottomInset(height, insets);
    const view = flow.getViewport();
    const boxOf = (node: (typeof current)[number]) => ({
      left: node.position.x,
      top: node.position.y,
      right: node.position.x + (node.width ?? 0),
      bottom: node.position.y + (node.height ?? 0),
    });
    // An open timeline card brings the pages and tags its rows link to when they fit beside it, else the card.
    let box = boxOf(anchor);
    if (anchor.type === 'timeline' && items.lines.length > 0) {
      const ends = new Set(items.lines.map(line => line.end));
      const all = [box, ...current.filter(node => ends.has(node.id)).map(boxOf)];
      const union = {
        left: Math.min(...all.map(b => b.left)),
        top: Math.min(...all.map(b => b.top)),
        right: Math.max(...all.map(b => b.right)),
        bottom: Math.max(...all.map(b => b.bottom)),
      };
      // The zoom at which the card and its line ends just fit; on a phone this is below the current zoom.
      const fitZoom = Math.min(
        (width - covered.left - covered.right - NUDGE_PADDING * 2) / (union.right - union.left),
        (height - top - bottom - NUDGE_PADDING * 2) / (union.bottom - union.top),
      );
      if (fitZoom >= CARD_MIN_ZOOM) box = union;
    }
    if (anchor.type === 'timeline') {
      const fitZoom = Math.max(
        CARD_MIN_ZOOM,
        Math.min(
          (width - covered.left - covered.right - NUDGE_PADDING * 2) / (box.right - box.left),
          (height - top - bottom - NUDGE_PADDING * 2) / (box.bottom - box.top),
        ),
      );
      if (fitZoom < view.zoom) {
        // Zoom out just enough, centring the card and its ends in the uncovered pane.
        const x = covered.left + (width - covered.left - covered.right) / 2 - ((box.left + box.right) / 2) * fitZoom;
        const y = top + (height - top - bottom) / 2 - ((box.top + box.bottom) / 2) * fitZoom;
        void flow.setViewport({ zoom: fitZoom, x, y }, duration ? { duration } : undefined);
        return;
      }
    }
    const dx = nudgeAxis(
      box.left * view.zoom + view.x - covered.left,
      (box.right - box.left) * view.zoom,
      width - covered.left - covered.right,
    );
    const dy = nudgeAxis(box.top * view.zoom + view.y - top, (box.bottom - box.top) * view.zoom, height - top - bottom);
    if (dx === 0 && dy === 0) return;
    void flow.setViewport({ zoom: view.zoom, x: view.x + dx, y: view.y + dy }, duration ? { duration } : undefined);
  }, []);

  // A host that hides the graph behind a Tree/Graph toggle gives it zero size at first, so fit when the
  // container first gets a non-zero size. Once it has been laid out, a new size (the window resized, a
  // banner appeared above it) keeps the zoom and re-centres, so it never undoes the user's zoom. At most
  // once a frame.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    let last = { width: container.clientWidth, height: container.clientHeight };
    let frame: number | undefined;
    // Set while the pane has been hidden, until a fit has run. A second resize can cancel the frame that
    // would have fitted, so this has to outlive the callback.
    let needsFit = false;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      const changed = width !== last.width || height !== last.height;
      if (last.width === 0 || last.height === 0) needsFit = true;
      last = { width, height };
      if ((!changed && !fitPending.current) || width === 0 || height === 0) return;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (needsFit || fitPending.current) {
          needsFit = false;
          fitInitial();
        } else nudgeToSelection();
      });
    });
    observer.observe(container);
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [hasNodes, fitInitial, nudgeToSelection]);

  // A selection made outside the graph (tree, search, a link) pans to that page at the current zoom. A
  // click on the graph itself leaves the view where the user put it.
  const selectedHere = useRef<string | null>(null);
  const selectedIsLoaded = !!selectedPageId && pagesById.has(selectedPageId);
  const initialized = useRef(false);
  useEffect(() => {
    if (initialized.current) nudgeToSelection(fitDuration(prefersMotion()));
  }, [insets.left, insets.right, insets.top, insets.bottom, nudgeToSelection]);

  // The first view is refitted while the graph is still filling in (ring pages, children, links arrive over the
  // first moments), until the user does anything or the window closes. After that the view is theirs.
  const settleUntil = useRef(0);
  const settledOn = useRef<string | null>(null);
  // What the last first-view fit was of, so a refetch that draws the same thing doesn't fit again.
  const fittedLayout = useRef('');
  const stopSettling = useCallback(() => {
    settleUntil.current = 0;
  }, []);
  useEffect(() => {
    if (!initialized.current) return;
    if ((selectedPageId ?? null) !== settledOn.current) settleUntil.current = 0;
    if (Date.now() >= settleUntil.current) return;
    const layout = nodes.map(node => `${node.id}@${node.position.x},${node.position.y}`).join('|');
    if (layout === fittedLayout.current) return;
    fittedLayout.current = layout;
    fitInitial();
  }, [nodes, selectedPageId, fitInitial]);
  useEffect(() => {
    if (!initialized.current || !selectedIsLoaded || !selectedPageId) return;
    const fromGraph = selectedHere.current === selectedPageId;
    selectedHere.current = null;
    if (fromGraph) return;
    nudgeToSelection(fitDuration(prefersMotion()));
  }, [selectedPageId, selectedIsLoaded, nudgeToSelection]);
  // A timeline card is far bigger than its circle, so when it opens the view moves just enough to show it,
  // and again once its item links arrive (read after the items), to bring in the pages they reach.
  // Paging Newer or Older keeps the same card, so the view stays put while its lines go and come back.
  const cardShown = !!openTimeline && !!timeline;
  const cardPopulated = cardShown && (timeline?.items.length ?? 0) > 0;
  const cardHasLines = itemView.lines.length > 0;
  const cardFitted = useRef<{ pageId: string | null; populated: boolean; lines: boolean } | null>(null);
  useEffect(() => {
    if (!cardShown) {
      cardFitted.current = null;
      return;
    }
    const prior = cardFitted.current?.pageId === openTimelineId ? cardFitted.current : null;
    const changed = !prior || (cardPopulated && !prior.populated) || (cardHasLines && !prior.lines);
    cardFitted.current = {
      pageId: openTimelineId,
      populated: cardPopulated || !!prior?.populated,
      lines: cardHasLines || !!prior?.lines,
    };
    if (changed && initialized.current) nudgeToSelection(fitDuration(prefersMotion()));
  }, [cardShown, cardPopulated, cardHasLines, openTimelineId, nudgeToSelection]);

  // First click selects; a click on the page that is already selected opens it. A double-click is the two.
  const activate = (page: KnowledgePagePayload) => {
    // A stand-in or a scope group isn't a page: the host loads or opens what it stands for.
    if (isChildPlaceholder(page) || isScopeGroup(page) || isRestCircle(page)) return onSelect(page);
    if (page.id === selectedPageId && onOpen) return onOpen(page);
    selectedHere.current = page.id;
    onSelect(page);
  };
  // Where the pointer went down, so a click that ends a pan isn't taken for a click on empty canvas.
  const pressedAt = useRef<{ x: number; y: number } | null>(null);

  // React Flow focuses nodes but only toggles its own selection on Enter or Space; route them like a click.
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const flowNode = (event.target as HTMLElement).closest<HTMLElement>('.react-flow__node');
    if (event.target !== flowNode) return;
    // An item tag opens the item it names, as a click on it does.
    const tag = flowNode?.querySelector<HTMLElement>('[data-testid="knowledge-item-tag"]');
    if (tag?.dataset.pageId && tag.dataset.itemId) {
      event.preventDefault();
      onOpenItem?.(tag.dataset.pageId, tag.dataset.itemId);
      return;
    }
    const id = flowNode?.dataset.id;
    const page = id ? pagesById.get(id) : undefined;
    if (!page) return;
    event.preventDefault();
    activate(page);
  };
  // React Flow hands these to every node and line, and re-renders them all when one changes. They read the
  // latest props through a ref so their identity never changes, and pointing at a page re-renders only the
  // pages whose own props changed.
  const latest = useRef({ activate, onPreview, onMentionSelect, onClearSelection, onOpenItem, laidOut, pagesById });
  latest.current = { activate, onPreview, onMentionSelect, onClearSelection, onOpenItem, laidOut, pagesById };
  const previewDot = (node: PageFlowNode) => {
    if (latest.current.laidOut.shape.form.get(node.id) === 'dot') latest.current.onPreview?.(node.data.page);
  };
  const onNodeMouseEnter = useCallback((_: unknown, node: PageFlowNode) => {
    if (node.type === 'itemTag') return;
    setPointerId(node.id);
    previewDot(node);
  }, []);
  const onNodeMouseLeave = useCallback(() => setPointerId(null), []);
  // A node the keyboard lands on gets the same name and highlight a pointer gets.
  const focusedNode = (target: EventTarget) => {
    if (!(target instanceof HTMLElement) || !target.matches('.react-flow__node')) return undefined;
    return latest.current.laidOut.nodes.find(node => node.id === target.dataset.id);
  };
  const onNodeFocus = (event: React.FocusEvent) => {
    const node = focusedNode(event.target);
    if (!node || node.type === 'itemTag') return;
    setKeyboardId(node.id);
    previewDot(node);
  };
  const onNodeBlur = (event: React.FocusEvent) => {
    if (focusedNode(event.target)) setKeyboardId(null);
  };
  const onNodeClick = useCallback((_: unknown, node: PageFlowNode) => {
    if (node.type === 'itemTag') {
      const tag = node.data as PageFlowNode['data'] & Partial<ItemTagData>;
      if (tag.itemId) latest.current.onOpenItem?.(node.data.page.id, tag.itemId);
      return;
    }
    if (!isPlaceholder(node.data.page)) latest.current.activate(node.data.page);
  }, []);
  const onEdgeClick = useCallback((event: React.MouseEvent, edge: Edge<RimEdgeData | ItemEdgeData>) => {
    const { onMentionSelect, pagesById } = latest.current;
    if (edge.data?.kind !== 'mention' || !onMentionSelect) return;
    const source = pagesById.get(edge.source);
    const target = pagesById.get(edge.target);
    if (!source || !target) return;
    const box = containerRef.current?.getBoundingClientRect();
    onMentionSelect({
      source,
      target,
      point: { x: event.clientX - (box?.left ?? 0), y: event.clientY - (box?.top ?? 0) },
      pane: { width: box?.width ?? 0, height: box?.height ?? 0 },
    });
  }, []);
  const onEdgeMouseEnter = useCallback((_: unknown, edge: Edge<RimEdgeData | ItemEdgeData>) => {
    if (edge.data?.kind === 'item') setPointedItemId(edge.data.itemId);
  }, []);
  const onEdgeMouseLeave = useCallback((_: unknown, edge: Edge<RimEdgeData | ItemEdgeData>) => {
    if (edge.data?.kind === 'item') setPointedItemId(null);
  }, []);
  const onPaneClick = useCallback((event: React.MouseEvent) => {
    const start = pressedAt.current;
    pressedAt.current = null;
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > CLICK_SLOP_PX) return;
    setTappedItemId(null);
    latest.current.onClearSelection?.();
  }, []);

  if (!hasNodes) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <Txt variant="body" tone="muted">
          No pages yet.
        </Txt>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      style={paneStyle}
      className="knowledge-graph relative size-full rounded-[inherit]"
      data-emphasis={neighbours ? 'on' : undefined}
      data-testid="knowledge-page-graph"
      onKeyDown={onKeyDown}
      onFocus={onNodeFocus}
      onBlur={onNodeBlur}
      onWheelCapture={stopSettling}
      onPointerDownCapture={event => {
        stopSettling();
        pressedAt.current = { x: event.clientX, y: event.clientY };
      }}
    >
      <GraphLegend
        collapsible={collapsibleLegend}
        branches={dotBranches}
        levels={drawnLevels}
        pins={drawnNodes.some(node => node.data.pinned)}
        sequences={drawnNodes.some(
          node => node.data.form === 'full' && !node.data.page.isScope && !!node.data.page.sequence,
        )}
        focused={!!selectedPageId && laidOut.positions.has(selectedPageId)}
        dots={[...laidOut.shape.form.values()].includes('dot')}
        linkEnds={laidOut.shape.linked.size > 0}
        drawn={legendEdgeStyles}
        counts={[...(hiddenLinks ?? [])].some(
          ([id, hidden]) => laidOut.shape.form.get(id) === 'full' && (hidden.in > 0 || hidden.out > 0),
        )}
      />
      <GraphCanvas
        nodes={drawnNodes}
        edges={emphasisedEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onInit={() => {
          initialized.current = true;
          settleUntil.current = Date.now() + INITIAL_SETTLE_MS;
          settledOn.current = fitState.current.selectedPageId ?? null;
          fittedLayout.current = fitState.current.nodes
            .map(node => `${node.id}@${node.position.x},${node.position.y}`)
            .join('|');
          fitInitial();
        }}
        minZoom={0.1}
        proOptions={{ hideAttribution: true }}
        nodesConnectable={false}
        nodesDraggable={false}
        // Lines do nothing from the keyboard; as tab stops they put a dozen stops before the first page.
        edgesFocusable={false}
        ariaLabelConfig={GRAPH_ARIA_LABELS}
        zoomOnScroll={!panOnScroll}
        onPaneClick={onPaneClick}
        onNodeMouseEnter={onNodeMouseEnter}
        onNodeMouseLeave={onNodeMouseLeave}
        onNodeClick={onNodeClick}
        onEdgeClick={onEdgeClick}
        onEdgeMouseEnter={onEdgeMouseEnter}
        onEdgeMouseLeave={onEdgeMouseLeave}
      />
      <div className="absolute bottom-3 left-3 z-10 translate-x-(--knowledge-tree-drawer-inset,0px) transition-transform duration-slow ease-out-custom motion-reduce:transition-none">
        <ButtonsGroup size="sm" aria-label="Zoom" data-knowledge-graph-zoom>
          <GraphZoomControls duration={KNOWLEDGE_GRAPH_TRANSITION_MS} onFitView={fit} />
        </ButtonsGroup>
      </div>
    </div>
  );
}
