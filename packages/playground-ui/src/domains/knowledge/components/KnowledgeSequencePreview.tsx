import { useState } from 'react';
import type { Ref } from 'react';

import { SEQUENCE_PREVIEW_LIMIT, sequenceItemText } from '../lib/sequencePreview';
import type { SequencePreview } from '../lib/sequencePreview';
import type { KnowledgePagePayload } from '../pageTypes';
import type { KnowledgeExplorerSequenceItem } from './KnowledgePageExplorer';

import { Badge } from '@/ds/components/Badge';
import { Txt } from '@/ds/components/Txt';
import { IconFileText } from '@/ds/icons/central/IconFileText';
import { cn } from '@/utils/cn';

const shortTime = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

/** A timeline item's short time, or a position item's place; a rail dot or number, so items never read as pages. */
function ItemMarker({
  item,
  orderBy,
  slot,
}: {
  item: KnowledgeExplorerSequenceItem;
  orderBy: SequencePreview['orderBy'];
  slot: number;
}) {
  if (orderBy === 'position') {
    return (
      <span
        data-testid="knowledge-sequence-item-slot"
        className="flex size-4 shrink-0 items-center justify-center rounded-full border border-border text-caption text-muted-foreground tabular-nums"
      >
        {slot}
      </span>
    );
  }
  const time = item.occurredAt ? new Date(item.occurredAt) : null;
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-muted-foreground" />
      {time && !Number.isNaN(time.getTime()) ? (
        <time
          data-testid="knowledge-sequence-item-time"
          dateTime={item.occurredAt ?? undefined}
          className="text-caption whitespace-nowrap text-muted-foreground tabular-nums"
        >
          {shortTime.format(time)}
        </time>
      ) : null}
    </span>
  );
}

/**
 * One item of a sequence as the sidebar and the graph card list it: its time or place, its type, its title
 * (or its body's first line). A child page's item gets the page icon, since opening it opens that page.
 */
export function KnowledgeSequenceItemLine({
  item,
  orderBy,
  slot,
}: {
  item: KnowledgeExplorerSequenceItem;
  orderBy: SequencePreview['orderBy'];
  slot: number;
}) {
  return (
    <>
      <ItemMarker item={item} orderBy={orderBy} slot={slot} />
      {item.pageId ? <IconFileText aria-hidden className="size-icon-xs shrink-0 text-muted-foreground" /> : null}
      {item.type ? (
        <Badge variant="neutral" size="sm">
          {item.type}
        </Badge>
      ) : null}
      <span className="min-w-0 flex-1 truncate">{sequenceItemText(item)}</span>
    </>
  );
}

/** The way to a sequence's full list: how many rows the preview leaves out, if any, then "Open list". */
export function KnowledgeSequenceMoreLabel({ count }: { count: number }) {
  return (
    <span className="flex items-center gap-1.5">
      {count > 0 ? <span data-testid="knowledge-sequence-more-count">{count} more</span> : null}
      <span className="underline-offset-2 hover:underline">Open list</span>
    </span>
  );
}

interface PreviewListProps {
  preview: SequencePreview | undefined;
  pending?: boolean;
  onOpenItem: (item: KnowledgeExplorerSequenceItem) => void;
  onOpenList: () => void;
  /** Most rows shown; the rest are counted. */
  limit?: number;
}

/** A sequence's first rows in its own order, then "N more · Open list" to the full list on the Page tab. */
export function KnowledgeSequencePreviewList({
  preview,
  pending,
  onOpenItem,
  onOpenList,
  limit = SEQUENCE_PREVIEW_LIMIT,
}: PreviewListProps) {
  const shown = preview?.items.slice(0, limit) ?? [];
  const count = preview ? preview.itemCount - shown.length : 0;
  const orderBy = preview?.orderBy ?? 'position';
  return (
    <div className="flex flex-col gap-1" data-testid="knowledge-sequence-preview">
      {pending && !preview ? (
        <Txt as="p" variant="meta" tone="muted">
          Loading items…
        </Txt>
      ) : null}
      {preview && shown.length === 0 ? (
        <Txt as="p" variant="meta" tone="muted">
          No items yet.
        </Txt>
      ) : null}
      {shown.length > 0 ? (
        <ul className="flex flex-col">
          {shown.map((item, index) => (
            <li key={item.id}>
              <button
                type="button"
                data-testid="knowledge-sequence-card-item"
                className="flex h-7 w-full items-center gap-2 rounded-sm px-1 text-left text-body-sm text-foreground hover:bg-fill-subtle"
                onClick={() => onOpenItem(item)}
              >
                <KnowledgeSequenceItemLine item={item} orderBy={orderBy} slot={index + 1} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <button
        type="button"
        data-testid="knowledge-sequence-card-open-list"
        className="self-start rounded-sm px-1 text-caption text-muted-foreground hover:text-foreground"
        onClick={onOpenList}
      >
        <KnowledgeSequenceMoreLabel count={count} />
      </button>
    </div>
  );
}

/**
 * The card a focused sequence opens over the graph on a narrow screen, where no page panel shows: its name,
 * its item count and its preview list. Items are not graph nodes.
 */
export function KnowledgeSequencePreviewCard({
  sequence,
  className,
  ref,
  ...list
}: PreviewListProps & { sequence: KnowledgePagePayload; className?: string; ref?: Ref<HTMLElement> }) {
  const total = list.preview?.itemCount ?? sequence.sequence?.itemCount;
  const [collapsed, setCollapsed] = useState(false);
  return (
    <section
      ref={ref}
      aria-label={`${sequence.name} items`}
      data-testid="knowledge-sequence-card"
      className={cn(
        'flex max-h-[35%] flex-col gap-1 overflow-y-auto rounded-md border border-border bg-card p-2 shadow-overlay',
        className,
      )}
    >
      <div className="flex items-center gap-2">
        <Txt as="h3" variant="label" tone="ink" className="min-w-0 flex-1 truncate">
          {sequence.name}
          {total !== undefined ? (
            <Txt as="span" variant="meta" tone="muted" className="ml-1.5">
              {total} {total === 1 ? 'item' : 'items'}
            </Txt>
          ) : null}
        </Txt>
        <button
          type="button"
          aria-expanded={!collapsed}
          data-testid="knowledge-sequence-card-toggle"
          className="shrink-0 rounded-sm px-1 text-caption text-muted-foreground hover:text-foreground"
          onClick={() => setCollapsed(current => !current)}
        >
          {collapsed ? 'Show items' : 'Hide items'}
        </button>
      </div>
      {collapsed ? null : <KnowledgeSequencePreviewList limit={3} {...list} />}
    </section>
  );
}
