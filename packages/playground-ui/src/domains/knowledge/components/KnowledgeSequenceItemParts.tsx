import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { knowledgePageRefIndex } from '../lib/pageRefs';
import type { KnowledgePageRefIndex } from '../lib/pageRefs';
import type { KnowledgePagePayload } from '../pageTypes';
import { KnowledgeDetailSection, KnowledgeLinkedMarkdown } from './KnowledgePageDetail';
import type { KnowledgeExplorerSequenceInfo, KnowledgeExplorerSequenceItem } from './KnowledgePageExplorer';

import { Badge } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { Input } from '@/ds/components/Input';
import { SearchInput } from '@/ds/components/SearchInput';
import { SkeletonText } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';

/** Every item, only untyped items, or one declared type. */
export type KnowledgeSequenceTypeFilter = { kind: 'all' } | { kind: 'untyped' } | { kind: 'type'; type: string };

const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** The schema that covers an item's properties: its declared type's, or the sequence's for an untyped one. */
function propertiesSchemaFor(info: KnowledgeExplorerSequenceInfo | undefined, type: string | null) {
  const schema = info?.itemSchema?.resolved;
  if (!schema) return undefined;
  return type === null ? schema.propertiesSchema : schema.types?.[type]?.propertiesSchema;
}

/** Declared properties first, in schema order, then the rest as the item stores them. */
function orderedProperties(
  properties: Record<string, unknown>,
  declared: Record<string, { type: string }> | undefined,
): Array<[string, unknown, string | undefined]> {
  const declaredKeys = Object.keys(declared ?? {}).filter(key => Object.hasOwn(properties, key));
  const rest = Object.keys(properties).filter(key => !declared || !Object.hasOwn(declared, key));
  return [...declaredKeys, ...rest].map(key => [key, properties[key], declared?.[key]?.type]);
}

function propertyText(value: unknown, type: string | undefined): string {
  if (type === 'date' && typeof value === 'string') {
    const time = new Date(value);
    if (!Number.isNaN(time.getTime())) return timeFormat.format(time);
  }
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every(part => typeof part !== 'object' || part === null)) return value.join(', ');
  return JSON.stringify(value);
}

// Without the host's page index, `[[links]]` show as unresolved text and the Markdown still renders.
const NO_PAGES = knowledgePageRefIndex([]);
const ignorePageClick = () => {};

/**
 * A title that repeats the body adds nothing on the card: either the whole body, or its start cut with an
 * ellipsis. Any other title is the author's and shows, even when the body starts with it.
 */
function titleRepeatsBody(title: string, body: string | null | undefined): boolean {
  if (!body) return false;
  // A `[[ref]]` counts as its whole address, so links to different pages never read as the same text.
  const bare = (text: string) =>
    text
      .replace(/\[\[([^\]]*)\]\]/g, (_, ref: string) => `\u0000[[${ref.trim().toLowerCase()}]]`)
      .replace(/@([\w.-]+)/g, (_, name: string) => `\u0000@${name.toLowerCase()}`)
      .replace(/\s+/g, ' ')
      .trim();
  const cut = /(…|\.\.\.)$/.test(title);
  const stem = bare(title.replace(/(…|\.\.\.)$/, ''));
  const text = bare(body);
  if (stem.length === 0) return text === '';
  return cut ? text.startsWith(stem) : text === stem;
}

function ItemRow({
  item,
  info,
  onOpenPage,
  links,
  focused,
}: {
  item: KnowledgeExplorerSequenceItem;
  info?: KnowledgeExplorerSequenceInfo;
  onOpenPage?: (pageId: string) => void;
  links?: { index: KnowledgePageRefIndex; onPageClick: (page: KnowledgePagePayload, itemId?: string) => void };
  /** The item a `[[page@itemId]]` link opened: marked and scrolled into view. */
  focused?: boolean;
}) {
  const rowRef = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    if (focused) rowRef.current?.scrollIntoView?.({ block: 'center' });
  }, [focused]);
  const typeLabel = item.type ? (info?.itemSchema?.resolved?.types?.[item.type]?.label ?? item.type) : null;
  const properties = item.properties
    ? orderedProperties(item.properties, propertiesSchemaFor(info, item.type)?.properties)
    : [];
  const pageId = item.pageId;
  return (
    <li
      ref={rowRef}
      aria-current={focused ? 'true' : undefined}
      data-item-id={item.id}
      className="flex flex-col gap-1 border-b border-border pb-3 last:border-b-0 last:pb-0"
      style={
        focused
          ? { borderColor: 'var(--chart-blue)', boxShadow: '0 0 0 1px var(--chart-blue)', borderRadius: 4, padding: 8 }
          : undefined
      }
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {typeLabel ? (
          <Badge variant="neutral" size="sm">
            {typeLabel}
          </Badge>
        ) : null}
        {item.occurredAt ? (
          <Txt as="span" variant="caption" tone="muted" className="tabular-nums">
            <time dateTime={item.occurredAt}>{timeFormat.format(new Date(item.occurredAt))}</time>
          </Txt>
        ) : null}
        {item.editedAt && !item.deletedAt ? (
          <Txt as="span" variant="caption" tone="muted">
            (edited)
          </Txt>
        ) : null}
      </div>
      {item.deletedAt ? (
        <Txt variant="body-sm" tone="muted" className="italic">
          Deleted
        </Txt>
      ) : (
        <>
          {item.title && !(pageId && onOpenPage) && titleRepeatsBody(item.title, item.body) ? null : item.title ? (
            pageId && onOpenPage ? (
              <Button variant="ghost" size="sm" className="self-start" onClick={() => onOpenPage(pageId)}>
                {item.title}
              </Button>
            ) : (
              <Txt as="strong" variant="body-sm" tone="ink" className="wrap-anywhere">
                {item.title}
              </Txt>
            )
          ) : null}
          {item.body ? (
            <div className="wrap-anywhere">
              <KnowledgeLinkedMarkdown
                text={item.body}
                keepLineBreaks
                index={links?.index ?? NO_PAGES}
                onPageClick={links?.onPageClick ?? ignorePageClick}
              />
            </div>
          ) : null}
          {item.links.length ? (
            <ul aria-label="Links" className="flex flex-col gap-0.5">
              {item.links.map(link => (
                <li key={link.url}>
                  <a href={link.url} target="_blank" rel="noreferrer" className="wrap-anywhere underline">
                    <Txt as="span" variant="body-sm">
                      {link.title ?? link.url}
                    </Txt>
                  </a>
                </li>
              ))}
            </ul>
          ) : null}
          {properties.length ? (
            <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-0.5">
              {properties.map(([key, value, type]) => (
                <div key={key} className="contents">
                  <dt>
                    <Txt as="span" variant="caption" tone="muted">
                      {key}
                    </Txt>
                  </dt>
                  <dd className="wrap-anywhere">
                    <Txt as="span" variant="caption">
                      {propertyText(value, type)}
                    </Txt>
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
        </>
      )}
    </li>
  );
}

export function KnowledgeSequenceItemsRoot({ children }: { children: ReactNode }) {
  return <KnowledgeDetailSection label="Items">{children}</KnowledgeDetailSection>;
}

export function KnowledgeSequenceItemsSchema({ info }: { info: KnowledgeExplorerSequenceInfo }) {
  const itemSchema = info.itemSchema;
  return (
    <>
      {' '}
      {itemSchema ? (
        <Txt as="p" variant="caption" tone="muted" title={itemSchema.resolved?.description}>
          {itemSchema.schemaMissing
            ? `Schema ${itemSchema.name} is not in Knowledge config, so new items are refused. Properties show as stored.`
            : `Schema ${itemSchema.name}`}
        </Txt>
      ) : null}
    </>
  );
}

export function KnowledgeSequenceItemsFilters({
  info,
  from,
  to,
  reversed,
  typeFilter,
  query,
  onQueryChange,
  onFromChange,
  onToChange,
  onReverse,
  onTypeChange,
}: {
  info: KnowledgeExplorerSequenceInfo;
  from: string;
  to: string;
  reversed: boolean;
  typeFilter: KnowledgeSequenceTypeFilter;
  query: string;
  onQueryChange: (query: string) => void;
  onFromChange: (value: string) => void;
  onToChange: (value: string) => void;
  onReverse: () => void;
  onTypeChange: (value: KnowledgeSequenceTypeFilter) => void;
}) {
  const [draft, setDraft] = useState(query);
  const position = info.orderBy === 'position';
  const declaredTypes = Object.entries(info.itemSchema?.resolved?.types ?? {});
  const orderLabel = position ? (reversed ? 'First first' : 'Last first') : reversed ? 'Newest first' : 'Oldest first';
  return (
    <>
      {' '}
      <div className="flex flex-wrap items-end gap-2">
        <form
          className="min-w-48 flex-1"
          onSubmit={event => {
            event.preventDefault();
            onQueryChange(draft.trim());
          }}
        >
          <SearchInput
            label="Search items"
            placeholder="Search items"
            size="sm"
            value={draft}
            onValueChange={value => {
              setDraft(value);
              if (!value.trim() && query) onQueryChange('');
            }}
          />
        </form>
        {position ? null : (
          <>
            <label className="flex flex-col gap-1">
              <Txt as="span" variant="caption" tone="muted">
                From
              </Txt>
              <Input
                type="datetime-local"
                size="sm"
                aria-label="From"
                value={from}
                onChange={event => onFromChange(event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1">
              <Txt as="span" variant="caption" tone="muted">
                To
              </Txt>
              <Input
                type="datetime-local"
                size="sm"
                aria-label="To"
                value={to}
                onChange={event => onToChange(event.target.value)}
              />
            </label>
          </>
        )}
        <Button variant="ghost" size="sm" disabled={!!query} onClick={() => onReverse()}>
          {orderLabel}
        </Button>
      </div>
      {declaredTypes.length ? (
        <div role="group" aria-label="Item type" className="flex flex-wrap gap-1">
          {[
            { key: 'all', label: 'All types', filter: { kind: 'all' } as KnowledgeSequenceTypeFilter },
            ...declaredTypes.map(([type, declared]) => ({
              key: `type:${type}`,
              label: declared.label ?? type,
              filter: { kind: 'type', type } as KnowledgeSequenceTypeFilter,
            })),
            { key: 'untyped', label: 'Untyped', filter: { kind: 'untyped' } as KnowledgeSequenceTypeFilter },
          ].map(option => {
            const active =
              option.filter.kind === typeFilter.kind &&
              (option.filter.kind !== 'type' || (typeFilter.kind === 'type' && option.filter.type === typeFilter.type));
            return (
              <Button
                key={option.key}
                variant={active ? 'default' : 'ghost'}
                size="sm"
                aria-pressed={active}
                onClick={() => onTypeChange(option.filter)}
              >
                {option.label}
              </Button>
            );
          })}
        </div>
      ) : null}
    </>
  );
}

export function KnowledgeSequenceItemsList({
  items,
  info,
  onOpenPage,
  links,
  isPending,
  isError,
  error,
  query,
  focusItemId,
}: {
  items: KnowledgeExplorerSequenceItem[];
  info: KnowledgeExplorerSequenceInfo;
  onOpenPage?: (pageId: string) => void;
  links?: { index: KnowledgePageRefIndex; onPageClick: (page: KnowledgePagePayload, itemId?: string) => void };
  isPending?: boolean;
  isError?: boolean;
  error?: Error | null;
  query?: string;
  /** The item to mark and scroll to, when it is in the list. */
  focusItemId?: string;
}) {
  return (
    <>
      {' '}
      {isPending ? (
        <div aria-label="Loading items" className="flex flex-col gap-2">
          <SkeletonText className="w-3/4" />
          <SkeletonText className="w-1/2" />
          <SkeletonText className="w-2/3" />
        </div>
      ) : isError ? (
        <Txt variant="body-sm" tone="muted">
          {error?.message ?? 'Failed to load the items'}
        </Txt>
      ) : items.length === 0 ? (
        <Txt variant="body-sm" tone="muted">
          {query ? 'No items match.' : 'No items here yet.'}
        </Txt>
      ) : (
        <ol aria-label="Sequence items" className="flex flex-col gap-3">
          {items.map(item => (
            <ItemRow
              key={item.id}
              item={item}
              info={info}
              onOpenPage={onOpenPage}
              links={links}
              focused={focusItemId !== undefined && item.id === focusItemId}
            />
          ))}
        </ol>
      )}
    </>
  );
}

export function KnowledgeSequenceItemsPagination({
  error,
  onRetry,
  hasMore,
  onLoadMore,
  loadLabel,
}: {
  error?: Error | null;
  onRetry: () => void;
  hasMore: boolean;
  onLoadMore: () => void;
  loadLabel: string;
}) {
  return (
    <>
      {' '}
      {error ? (
        <div className="flex flex-wrap items-center gap-2">
          <Txt variant="body-sm" tone="muted">
            {error?.message ?? 'Failed to load more items'}
          </Txt>
          <Button variant="ghost" size="sm" onClick={onRetry}>
            Retry
          </Button>
        </div>
      ) : null}
      {hasMore ? (
        <Button variant="ghost" size="sm" className="self-start" onClick={onLoadMore}>
          {loadLabel}
        </Button>
      ) : null}
    </>
  );
}
