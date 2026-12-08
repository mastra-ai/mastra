import { useRef } from 'react';
import type { CSSProperties, MouseEvent } from 'react';

import {
  TIMELINE_CARD_BORDER,
  TIMELINE_PORT_RING,
  TIMELINE_PORT_SIZE,
  TIMELINE_CARD_FOOTER,
  TIMELINE_CARD_HEADER,
  TIMELINE_CARD_ROW,
  TIMELINE_CARD_RULE,
  TIMELINE_CARD_WIDTH,
  timelineCardHeight,
} from '../lib/timelineCard';

import { Badge } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/utils/cn';

/** One item row of a timeline card. */
export interface KnowledgeTimelineCardItem {
  id: string;
  title: string | null;
  type: string | null;
  occurredAt: string | null;
}

/**
 * One link of a shown item: out of it to `pageId` (and `endItemId` on that page, for a `[[page@item]]` link),
 * or into it from there. `endTitle` names the item at the other end when there is one.
 */
export interface KnowledgeTimelineCardLink {
  itemId: string;
  direction: 'in' | 'out';
  pageId: string;
  endItemId: string | null;
  endTitle: string | null;
  count: number;
}

/** What the selected timeline shows in the graph: one page of its items and their links. */
export interface KnowledgeTimelineCardData {
  pageId: string;
  items: KnowledgeTimelineCardItem[];
  links: KnowledgeTimelineCardLink[];
  /** Rows whose links one way were cut short by the read: `links` lists only some, so their count is a lower bound. */
  moreLinks?: ReadonlyArray<{ itemId: string; direction: 'in' | 'out' }>;
  /** Every item on the timeline, when the store counts them. */
  total: number | null;
  hasNewer: boolean;
  hasOlder: boolean;
  pending?: boolean;
  /** The items failed to load: the card says so instead of claiming the timeline is empty. */
  failed?: boolean;
  /** The items loaded but their links did not: the card says so instead of drawing them as unlinked. */
  linksFailed?: boolean;
}

/** A row's link counts; `inMore`/`outMore` mark a count the read cut short. */
export interface KnowledgeTimelineRowLinks {
  in: number;
  out: number;
  inMore?: boolean;
  outMore?: boolean;
}

/** Which way the lines at one side of a row run: out of the item, into it, or both. */
export type KnowledgeTimelineCardPort = 'in' | 'out' | 'both';

/** Per item, the sides of its row that drawn lines leave from. */
export type KnowledgeTimelineCardPorts = ReadonlyMap<
  string,
  { left?: KnowledgeTimelineCardPort; right?: KnowledgeTimelineCardPort }
>;

// The graph draws links out of an item green and links into it orange; a port takes its line's colour.
const PORT_COLOR = { out: 'var(--chart-green)', in: 'var(--chart-orange)' } as const;

/** A dot centred on the card's outline at a row's middle, where that row's lines leave the card. */
function RowPort({
  itemId,
  side,
  direction,
}: {
  itemId: string;
  side: 'left' | 'right';
  direction: KnowledgeTimelineCardPort;
}) {
  const fill = PORT_COLOR[direction === 'in' ? 'in' : 'out'];
  return (
    <span
      aria-hidden
      data-testid="knowledge-timeline-port"
      data-item-id={itemId}
      data-side={side}
      data-direction={direction}
      className="pointer-events-none absolute top-1/2 rounded-full"
      style={{
        width: TIMELINE_PORT_SIZE,
        height: TIMELINE_PORT_SIZE,
        background: fill,
        // A ring in the canvas colour keeps the dot apart from the outline; both ways adds an orange ring past it.
        boxShadow: `0 0 0 ${TIMELINE_PORT_RING}px var(--background)${
          direction === 'both' ? `, 0 0 0 ${2 * TIMELINE_PORT_RING}px ${PORT_COLOR.in}` : ''
        }`,
        // The row sits inside the border: the dot's middle sits on the border, half in and half out.
        [side]: -(TIMELINE_CARD_BORDER / 2 + TIMELINE_PORT_SIZE / 2),
        transform: 'translateY(-50%)',
      }}
    />
  );
}

const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const count = new Intl.NumberFormat();

function RowDate({ at }: { at: string | null }) {
  const time = at ? new Date(at) : null;
  if (!time || Number.isNaN(time.getTime())) return <span aria-hidden className="w-12 shrink-0" />;
  return (
    <time dateTime={at ?? undefined} className="w-12 shrink-0 text-caption text-muted-foreground tabular-nums">
      {shortDate.format(time)}
    </time>
  );
}

/** A paging press stays on the card: in a graph node it would otherwise open the timeline page too. */
const pressed = (action?: () => void) => (event: MouseEvent) => {
  event.stopPropagation();
  action?.();
};

export interface KnowledgeTimelineCardProps {
  name: string;
  data: KnowledgeTimelineCardData;
  /** Links into and out of the whole timeline page, from other pages. */
  pageLinks?: { in: number; out: number };
  /** Per item, how many of its links end on pages the graph doesn't draw. */
  hiddenLinks?: ReadonlyMap<string, number>;
  /** Per item, how many links go out of it and into it, drawn or not. */
  itemLinks?: ReadonlyMap<string, KnowledgeTimelineRowLinks>;
  selected?: boolean;
  onNewer?: () => void;
  onOlder?: () => void;
  onOpenItem?: (itemId: string) => void;
  /** Per item, where its drawn lines leave the card: each such row gets a port dot there. */
  ports?: KnowledgeTimelineCardPorts;
  /** The item whose lines are brought forward: its row stands out and the others dim. */
  activeItemId?: string | null;
  /** The mouse moved onto a row (its item id) or off it (null). */
  onPointItem?: (itemId: string | null) => void;
  /** A finger tapped a row that wasn't active: show its lines. A second tap opens the item. */
  onTapItem?: (itemId: string) => void;
  className?: string;
  style?: CSSProperties;
}

const linkWord = (n: number, more?: boolean) => (n === 1 && !more ? 'link' : 'links');
const countWords = (n: number, more: boolean | undefined, way: string) =>
  `${n}${more ? ' or more' : ''} ${way} ${linkWord(n, more)}`;

/** Link counts in the colours of their lines: orange `→in`, then green `out→`. */
function LinkCounts({ links, className }: { links: KnowledgeTimelineRowLinks; className?: string }) {
  return (
    <span className={cn('flex shrink-0 gap-1 tabular-nums', className)}>
      {links.in > 0 ? (
        <span aria-label={countWords(links.in, links.inMore, 'incoming')} style={{ color: PORT_COLOR.in }}>
          →{links.in}
          {links.inMore ? '+' : null}
        </span>
      ) : null}
      {links.out > 0 ? (
        <span aria-label={countWords(links.out, links.outMore, 'outgoing')} style={{ color: PORT_COLOR.out }}>
          {links.out}
          {links.outMore ? '+' : null}→
        </span>
      ) : null}
    </span>
  );
}

/**
 * A timeline opened in place in the graph: its name and how many items it shows of how many, one row per
 * item, and Newer/Older to page. Lines to the rows are the graph's to draw; this is layout only.
 */
export function KnowledgeTimelineCard({
  name,
  data,
  pageLinks,
  hiddenLinks,
  itemLinks,
  selected,
  onNewer,
  onOlder,
  onOpenItem,
  ports,
  activeItemId,
  onPointItem,
  onTapItem,
  className,
  style,
}: KnowledgeTimelineCardProps) {
  // Touch has no hover, so on touch the first tap on a row shows its lines instead of opening it.
  const pointer = useRef<string | null>(null);
  const shown = data.items.length;
  return (
    <div
      data-testid="knowledge-timeline-card"
      data-selected={selected || undefined}
      className={cn('knowledge-circle flex flex-col rounded-lg bg-card shadow-raised', className)}
      style={{
        width: TIMELINE_CARD_WIDTH,
        height: timelineCardHeight(shown),
        borderWidth: TIMELINE_CARD_BORDER,
        ...style,
      }}
    >
      <div className="flex shrink-0 flex-col justify-center px-3" style={{ height: TIMELINE_CARD_HEADER }}>
        <div className="flex items-center gap-2">
          <Txt as="span" variant="eyebrow" tone="muted">
            Timeline
          </Txt>
          <Txt as="span" variant="meta" tone="muted" numeric className="ml-auto">
            {data.total === null ? `${shown} shown` : `${count.format(shown)} of ${count.format(data.total)}`}
          </Txt>
        </div>
        <div className="flex items-center gap-2">
          <Txt as="span" variant="label" tone="ink" truncate className="min-w-0 flex-1">
            {name}
          </Txt>
          {data.linksFailed && shown > 0 ? (
            <Txt as="span" variant="meta" tone="muted" className="shrink-0">
              Couldn’t load links.
            </Txt>
          ) : pageLinks && pageLinks.in + pageLinks.out > 0 ? (
            <Txt as="span" variant="meta" numeric className="shrink-0">
              <LinkCounts links={pageLinks} />
            </Txt>
          ) : null}
        </div>
      </div>
      <ul
        className="flex flex-col border-border"
        style={{ borderTopWidth: TIMELINE_CARD_RULE, borderBottomWidth: TIMELINE_CARD_RULE }}
      >
        {shown === 0 ? (
          <li className="flex items-center px-3" style={{ height: TIMELINE_CARD_ROW }}>
            <Txt as="span" variant="meta" tone="muted">
              {data.pending ? 'Loading items…' : data.failed ? 'Couldn’t load items.' : 'No items yet.'}
            </Txt>
          </li>
        ) : (
          data.items.map(item => {
            const links = itemLinks?.get(item.id);
            const hidden = hiddenLinks?.get(item.id) ?? 0;
            const port = ports?.get(item.id);
            const active = activeItemId === item.id;
            const dimmed = !!activeItemId && !active;
            return (
              <li key={item.id} className="relative">
                {port?.left ? <RowPort itemId={item.id} side="left" direction={port.left} /> : null}
                {port?.right ? <RowPort itemId={item.id} side="right" direction={port.right} /> : null}
                <button
                  type="button"
                  data-testid="knowledge-timeline-row"
                  data-item-id={item.id}
                  data-active={active || undefined}
                  data-dimmed={dimmed || undefined}
                  className={cn(
                    'flex w-full items-center gap-2 px-3 text-left text-body-sm text-foreground transition-opacity hover:bg-fill-subtle',
                    active && 'bg-fill-subtle',
                    dimmed && 'opacity-40',
                  )}
                  style={{ height: TIMELINE_CARD_ROW }}
                  onPointerDown={event => {
                    pointer.current = event.pointerType;
                  }}
                  onPointerEnter={event => {
                    if (event.pointerType === 'mouse') onPointItem?.(item.id);
                  }}
                  onPointerCancel={() => {
                    pointer.current = null;
                  }}
                  onPointerLeave={event => {
                    pointer.current = null;
                    if (event.pointerType === 'mouse') onPointItem?.(null);
                  }}
                  onClick={event => {
                    // The card sits in a graph node: a row opens its item, not the timeline page.
                    event.stopPropagation();
                    const touched = event.detail !== 0 && (pointer.current === 'touch' || pointer.current === 'pen');
                    pointer.current = null;
                    // A first tap shows the lines of a row that draws any; a row without lines opens at once.
                    if (touched && onTapItem && port && activeItemId !== item.id) onTapItem(item.id);
                    else onOpenItem?.(item.id);
                  }}
                >
                  <RowDate at={item.occurredAt} />
                  {item.type ? (
                    <Badge variant="neutral" size="sm">
                      {item.type}
                    </Badge>
                  ) : null}
                  <span className="min-w-0 flex-1 truncate">{item.title ?? 'Untitled'}</span>
                  {links && links.in + links.out > 0 ? <LinkCounts links={links} className="text-caption" /> : null}
                  {hidden > 0 ? (
                    <span
                      data-testid="knowledge-timeline-row-hidden"
                      title={`${hidden} more ${hidden === 1 ? 'link' : 'links'} to pages not shown`}
                      className="shrink-0 text-caption text-muted-foreground tabular-nums"
                    >
                      +{hidden}
                    </span>
                  ) : null}
                </button>
              </li>
            );
          })
        )}
      </ul>
      <div className="mt-auto flex items-center justify-between gap-2 px-3" style={{ height: TIMELINE_CARD_FOOTER }}>
        <Button size="sm" disabled={!data.hasNewer || !onNewer} onClick={pressed(onNewer)}>
          Newer
        </Button>
        <Button size="sm" disabled={!data.hasOlder || !onOlder} onClick={pressed(onOlder)}>
          Older
        </Button>
      </div>
    </div>
  );
}
