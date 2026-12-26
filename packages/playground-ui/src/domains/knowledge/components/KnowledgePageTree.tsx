import { defaultRangeExtractor, observeElementRect, useVirtualizer } from '@tanstack/react-virtual';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';

import { scopeSource, scopeTitle } from '../lib/pageAddress';
import { sequenceItemCountLabel } from '../lib/pageKind';
import { buildPageTree, childCountLabel, pageAncestorIds, visiblePageRows } from '../lib/pageTree';
import { composeSequenceRows } from '../lib/sequencePreview';
import type { SequencePreview, SequenceTreeEntry } from '../lib/sequencePreview';
import { prefersMotion } from '../lib/useLeavingNodes';
import type { KnowledgePagePayload } from '../pageTypes';
import type { KnowledgeExplorerSequenceItem } from './KnowledgePageExplorer';
import { KnowledgeSequenceItemLine, KnowledgeSequenceMoreLabel } from './KnowledgeSequencePreview';
import { KnowledgeSourceIcon } from './KnowledgeSourceIcon';

import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { IconClock } from '@/ds/icons/central/IconClock';
import { IconConsole } from '@/ds/icons/central/IconConsole';
import { IconFileText } from '@/ds/icons/central/IconFileText';
import { IconFolder1 } from '@/ds/icons/central/IconFolder1';
import { IconListNumbers } from '@/ds/icons/central/IconListNumbers';
import { IconPin } from '@/ds/icons/central/IconPin';
import { cn } from '@/utils/cn';

/**
 * The box of the nearest ancestor (or the element itself) that really scrolls vertically. The tree sets
 * `overflow-y: auto` itself but, as tall as its rows, never overflows; a parent is what scrolls, so a
 * node counts only when its content is taller than it is.
 */
function scrollingBox(element: HTMLElement | null): DOMRect | undefined {
  let overflowing: HTMLElement | undefined;
  for (let node = element; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY !== 'auto' && overflowY !== 'scroll' && overflowY !== 'overlay') continue;
    if (node.scrollHeight > node.clientHeight) return node.getBoundingClientRect();
    overflowing ??= node;
  }
  return (overflowing ?? element)?.getBoundingClientRect();
}

/** Where in the scroller a row focused from elsewhere lands, as a fraction of its height from the top. */
const SCROLL_ROW_AT = 1 / 3;
/** A row between these fractions of the scroller is comfortably in view and is not moved. */
const COMFORT_TOP = 0.1;
const COMFORT_BOTTOM = 0.7;

/** The key {@link KnowledgePageTree}'s `loadMore` uses for the root level. */
export const KNOWLEDGE_TREE_ROOT = '';

const NO_PREVIEWS: ReadonlyMap<string, SequencePreview> = new Map();

const entryKey = (entry: SequenceTreeEntry) =>
  entry.kind === 'page'
    ? entry.row.page.id
    : entry.kind === 'item'
      ? `item:${entry.sequence.id}:${entry.item.id}`
      : `more:${entry.sequence.id}`;
const entryDepth = (entry: SequenceTreeEntry) => (entry.kind === 'page' ? entry.row.depth : entry.depth);

/**
 * The Knowledge page tree: scopes and pages nested by parent, siblings in
 * stored order. Selecting a page from elsewhere (graph, search) opens the path
 * to it. Keyboard follows the WAI-ARIA tree pattern: Up/Down move, Right opens
 * or enters, Left closes or goes to the parent, Enter/Space selects.
 *
 * A host that loads the tree a level at a time passes `mayHaveChildren` (so unloaded pages still offer
 * a chevron), listens to `onExpandedChange` to load the opened levels, and passes `loadMore` for
 * levels with more children to fetch. A page's `childCount`, when the server sends one, shows beside
 * its name. Selecting a page with children also opens it.
 *
 * A host that lists sequence items passes `onOpenSequenceList`: a sequence with items then always has a
 * chevron, and opening it shows the `sequencePreviews` rows the host loaded for it, in the sequence's
 * order, with "N more · Open list" after them. Item rows join the keyboard order like pages.
 */
export function KnowledgePageTree({
  pages,
  pinnedIds,
  selectedPageId,
  onSelect,
  initiallyExpanded,
  mayHaveChildren,
  onExpandedChange,
  loadMore,
  sequencePreviews = NO_PREVIEWS,
  onOpenSequenceItem,
  onOpenSequenceList,
  'aria-label': ariaLabel = 'Knowledge pages',
}: {
  pages: KnowledgePagePayload[];
  pinnedIds?: readonly string[];
  selectedPageId?: string | null;
  onSelect: (page: KnowledgePagePayload) => void;
  /** Ids open on first render; everything starts closed without it. */
  initiallyExpanded?: Iterable<string>;
  /** True for a page whose children are not loaded yet, so it can still be opened. */
  mayHaveChildren?: (page: KnowledgePagePayload) => boolean;
  onExpandedChange?: (expanded: ReadonlySet<string>) => void;
  /** Parent id ({@link KNOWLEDGE_TREE_ROOT} for the roots) to a loader for its next children. */
  loadMore?: ReadonlyMap<string, () => void>;
  /** The first rows of each opened sequence, by its page id. */
  sequencePreviews?: ReadonlyMap<string, SequencePreview>;
  onOpenSequenceItem?: (sequence: KnowledgePagePayload, item: KnowledgeExplorerSequenceItem) => void;
  onOpenSequenceList?: (sequence: KnowledgePagePayload) => void;
  'aria-label'?: string;
}) {
  const roots = useMemo(() => buildPageTree(pages), [pages]);
  const pinned = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(initiallyExpanded));
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const itemRefs = useRef(new Map<string, HTMLDivElement>());

  // Open the path to a selection once. Later renders with the same selection and path (a refetch, a
  // level loading) leave it alone, so a parent the user collapses over the selection stays collapsed.
  const revealed = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedPageId) {
      // Forget the last reveal, so picking the same page again after a clear opens its path.
      revealed.current = null;
      return;
    }
    const path = pageAncestorIds(pages, selectedPageId);
    const key = [selectedPageId, ...path].join('/');
    if (revealed.current === key) return;
    revealed.current = key;
    setExpanded(current => (path.every(id => current.has(id)) ? current : new Set([...current, ...path])));
  }, [pages, selectedPageId]);

  useEffect(() => {
    onExpandedChange?.(expanded);
  }, [expanded, onExpandedChange]);

  const rows = useMemo(
    () =>
      visiblePageRows(roots, expanded).map(row =>
        !row.hasChildren &&
        (mayHaveChildren?.(row.page) ||
          (!!onOpenSequenceList && !row.page.isScope && (row.page.sequence?.itemCount ?? 0) > 0))
          ? { ...row, hasChildren: true }
          : row,
      ),
    [roots, expanded, mayHaveChildren, onOpenSequenceList],
  );
  const entries = useMemo(() => composeSequenceRows(rows, sequencePreviews), [rows, sequencePreviews]);
  // Bring the selected row into view when it is selected, as soon as it exists, and again if rows that load
  // later push it out of view (a deep page's levels arrive one after another). Once the user scrolls, presses a key or
  // a pointer in the tree it is left alone. The row goes a third of the way down the scroller, middle-top, not
  // hard against its bottom edge; keyboard focus is not moved.
  const scroller = useRef<HTMLDivElement>(null);
  const scrolledTo = useRef<string | null>(null);
  const userScrolled = useRef(false);
  useEffect(() => {
    if (!selectedPageId) {
      scrolledTo.current = null;
      return;
    }
    const element = itemRefs.current.get(selectedPageId);
    if (!element) return;
    const first = scrolledTo.current !== selectedPageId;
    if (first) {
      scrolledTo.current = selectedPageId;
      userScrolled.current = false;
    } else if (userScrolled.current) return;
    const box = scrollingBox(scroller.current);
    const at = element.getBoundingClientRect();
    if (!first && !box) return;
    if (!first && box && box.height === 0 && at.top >= box.top && at.bottom <= box.bottom) return;
    if (box && box.height > 0) {
      // A row already well inside the scroller stays where it is.
      const inView = at.top >= box.top + box.height * COMFORT_TOP && at.bottom <= box.top + box.height * COMFORT_BOTTOM;
      if (inView) return;
      // Otherwise it lands a third of the way down; the browser clamps this at the top and bottom of the list.
      element.style.scrollMarginTop = `${box.height * SCROLL_ROW_AT}px`;
    }
    element.scrollIntoView?.({ block: 'start', behavior: first && prefersMotion() ? 'smooth' : 'auto' });
    // The margin only steers this scroll; left on, focus() scrolls and a resized pane would keep a stale gap.
    element.style.scrollMarginTop = '';
  }, [entries, selectedPageId]);
  const activeId =
    focusedId && entries.some(entry => entryKey(entry) === focusedId)
      ? focusedId
      : (rows.find(row => row.page.id === selectedPageId)?.page.id ?? rows[0]?.page.id);

  // Compute the ends of subtrees before windowing: their ancestors can be offscreen.
  const endings = useMemo(() => {
    const ancestorAt: string[] = [];
    return entries.map((entry, index) => {
      const depthHere = entryDepth(entry);
      if (entry.kind === 'page') ancestorAt[depthHere] = entry.row.page.id;
      // Levels whose last loaded child is this row's subtree end here: offer their next children.
      const nextEntry = entries[index + 1];
      const nextDepth = nextEntry ? entryDepth(nextEntry) : -1;
      const closing: Array<{ parentId: string; depth: number }> = [];
      for (let depth = depthHere - 1; depth >= nextDepth; depth--) {
        const parentId = depth < 0 ? KNOWLEDGE_TREE_ROOT : ancestorAt[depth];
        if (parentId !== undefined) closing.push({ parentId, depth: depth + 1 });
      }
      if (entry.kind === 'page' && entry.row.expanded && nextDepth !== depthHere + 1)
        closing.unshift({ parentId: entry.row.page.id, depth: depthHere + 1 });
      return closing.filter(({ parentId }) => loadMore?.has(parentId));
    });
  }, [entries, loadMore]);
  const windowed = entries.length > 100;
  const pendingFocus = useRef<string | null>(null);
  const virtualizer = useVirtualizer({
    enabled: windowed,
    count: entries.length,
    getScrollElement: () => scroller.current,
    getItemKey: index => (entries[index] ? entryKey(entries[index]) : index),
    // Page and load-more rows use h-8; sequence previews use h-7.
    estimateSize: index => (entries[index]?.kind === 'page' ? 32 : 28) + 32 * (endings[index]?.length ?? 0),
    overscan: 8,
    initialRect: { width: 288, height: 800 },
    observeElementRect: (instance, onRect) =>
      observeElementRect(instance, rect => onRect(rect.height ? rect : { width: 288, height: 800 })),
    rangeExtractor: range => {
      // Keep the tab stop, selection and load-more buttons reachable outside the viewport.
      const indexes = new Set(defaultRangeExtractor(range));
      entries.forEach((entry, i) => {
        if (entryKey(entry) === activeId || entryKey(entry) === selectedPageId || endings[i]?.length) indexes.add(i);
      });
      return [...indexes].sort((a, b) => a - b);
    },
  });
  useLayoutEffect(() => {
    if (!pendingFocus.current) return;
    itemRefs.current.get(pendingFocus.current)?.focus();
    pendingFocus.current = null;
  }, [focusedId]);

  const toggle = (id: string, open: boolean) =>
    setExpanded(current => {
      if (current.has(id) === open) return current;
      const next = new Set(current);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });

  const focus = (id: string | undefined) => {
    if (!id) return;
    setFocusedId(id);
    const element = itemRefs.current.get(id);
    if (element) element.focus();
    else pendingFocus.current = id;
  };

  const keyAt = (index: number) => {
    const entry = entries[index];
    return entry ? entryKey(entry) : undefined;
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>, index: number) => {
    const entry = entries[index];
    if (!entry) return;
    const row = entry.kind === 'page' ? entry.row : null;
    const depth = entryDepth(entry);
    switch (event.key) {
      case 'ArrowDown':
        focus(keyAt(index + 1));
        break;
      case 'ArrowUp':
        focus(keyAt(index - 1));
        break;
      case 'ArrowRight': {
        const below = entries[index + 1];
        if (row?.hasChildren && !row.expanded) toggle(row.page.id, true);
        // Enters the first child. An opened row whose children are still loading has none to enter.
        else if (row?.expanded && below && entryDepth(below) > depth) focus(entryKey(below));
        break;
      }
      case 'ArrowLeft': {
        if (row?.expanded) {
          toggle(row.page.id, false);
          break;
        }
        const parent = entries.slice(0, index).findLast(candidate => entryDepth(candidate) < depth);
        focus(parent ? entryKey(parent) : undefined);
        break;
      }
      case 'Enter':
      case ' ':
        if (row) onSelect(row.page);
        else if (entry.kind === 'item') onOpenSequenceItem?.(entry.sequence, entry.item);
        else if (entry.kind === 'more') onOpenSequenceList?.(entry.sequence);
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  if (rows.length === 0) {
    return <p className="px-3 py-2 text-body text-muted-foreground">No pages yet.</p>;
  }

  const mounted = windowed ? virtualizer.getVirtualItems() : entries.map((_, index) => ({ index, start: 0, end: 0 }));
  return (
    <div
      ref={scroller}
      role="tree"
      aria-label={ariaLabel}
      className="max-h-full min-h-0 overflow-y-auto py-1"
      onWheel={() => (userScrolled.current = true)}
      onTouchMove={() => (userScrolled.current = true)}
      onPointerDown={() => (userScrolled.current = true)}
      onKeyDown={() => (userScrolled.current = true)}
    >
      {mounted.map(({ index, start }, slot) => {
        const entry = entries[index];
        if (!entry) return null;
        const gap = start - (mounted[slot - 1]?.end ?? 0);
        const spacer = gap > 0 ? <div aria-hidden style={{ height: gap }} /> : null;
        const key = entryKey(entry);
        const depthHere = entryDepth(entry);
        const closing = endings[index] ?? [];
        const loadMoreRows = closing.map(({ parentId, depth }) => {
          const more = loadMore?.get(parentId);
          return more ? (
            <button
              key={`more-${parentId}`}
              type="button"
              className="flex h-8 w-full items-center text-left text-caption text-muted-foreground hover:text-foreground"
              style={{ paddingLeft: `${depth * 12 + 42}px` }}
              onClick={more}
            >
              Load more
            </button>
          ) : null;
        });
        const setRef = (element: HTMLDivElement | null) => {
          if (element) itemRefs.current.set(key, element);
          else itemRefs.current.delete(key);
        };
        if (entry.kind !== 'page') {
          const open = () =>
            entry.kind === 'item'
              ? onOpenSequenceItem?.(entry.sequence, entry.item)
              : onOpenSequenceList?.(entry.sequence);
          return (
            <Fragment key={key}>
              {spacer}
              <div
                ref={setRef}
                role="treeitem"
                aria-level={depthHere + 1}
                aria-selected={false}
                tabIndex={key === activeId ? 0 : -1}
                data-testid={entry.kind === 'item' ? 'knowledge-tree-sequence-item' : 'knowledge-tree-sequence-more'}
                onFocus={() => setFocusedId(key)}
                onKeyDown={event => onKeyDown(event, index)}
                onClick={open}
                className={cn(
                  'flex h-7 cursor-pointer items-center gap-2 rounded-md pr-2 outline-none hover:bg-fill-subtle focus-visible:bg-fill-subtle',
                  entry.kind === 'item' ? 'text-body-sm text-foreground' : 'text-caption text-muted-foreground',
                )}
                style={{ paddingLeft: `${depthHere * 12 + 24}px` }}
              >
                {entry.kind === 'item' ? (
                  <KnowledgeSequenceItemLine item={entry.item} orderBy={entry.orderBy} slot={entry.slot} />
                ) : (
                  <KnowledgeSequenceMoreLabel count={entry.count} />
                )}
              </div>
              {loadMoreRows}
            </Fragment>
          );
        }
        const { row } = entry;
        const selected = row.page.id === selectedPageId;
        return (
          <Fragment key={key}>
            {spacer}
            <div
              ref={setRef}
              role="treeitem"
              aria-level={row.depth + 1}
              aria-selected={selected}
              aria-expanded={row.hasChildren ? row.expanded : undefined}
              tabIndex={row.page.id === activeId ? 0 : -1}
              onFocus={() => setFocusedId(row.page.id)}
              onKeyDown={event => onKeyDown(event, index)}
              onClick={() => {
                onSelect(row.page);
                // Selecting a page with children opens it too, which loads them in a lazily loaded tree.
                if (row.hasChildren) toggle(row.page.id, true);
              }}
              className={cn(
                'flex h-8 cursor-pointer items-center gap-2 rounded-md pr-2 text-body-sm text-foreground outline-none focus-visible:bg-fill-subtle',
                selected ? 'bg-fill-hover' : 'hover:bg-fill-subtle',
              )}
              style={{ paddingLeft: `${row.depth * 12 + 4}px` }}
            >
              {row.hasChildren ? (
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={row.expanded ? `Collapse ${scopeTitle(row.page)}` : `Expand ${scopeTitle(row.page)}`}
                  className="flex size-3 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
                  onClick={event => {
                    event.stopPropagation();
                    toggle(row.page.id, !row.expanded);
                  }}
                >
                  <DisclosureChevron direction="right" open={row.expanded} className="size-3" />
                </button>
              ) : (
                <span className="size-3 shrink-0" aria-hidden />
              )}
              {entry.slot ? (
                <span
                  data-testid="knowledge-sequence-item-slot"
                  className="flex size-4 shrink-0 items-center justify-center rounded-full border border-border text-caption text-muted-foreground tabular-nums"
                >
                  {entry.slot}
                </span>
              ) : null}
              <span className="flex shrink-0 items-center text-muted-foreground [&>svg]:size-icon-sm" aria-hidden>
                {scopeSource(row.page)?.icon ? (
                  <KnowledgeSourceIcon page={row.page} />
                ) : row.page.isScope ? (
                  <IconFolder1 />
                ) : row.page.sequence?.orderBy === 'timeline' ? (
                  <IconClock data-testid="knowledge-tree-icon-timeline" />
                ) : row.page.sequence ? (
                  <IconListNumbers data-testid="knowledge-tree-icon-ordered" />
                ) : row.page.function ? (
                  <IconConsole data-testid="knowledge-tree-icon-function" />
                ) : row.hasChildren ? (
                  <IconFolder1 />
                ) : (
                  <IconFileText />
                )}
              </span>
              <span className={cn('min-w-0 flex-1 truncate', row.page.isScope && 'font-medium')}>
                {scopeTitle(row.page)}
              </span>
              {sequenceItemCountLabel(row.page) ? (
                <span
                  data-testid="knowledge-tree-item-count"
                  className="shrink-0 text-caption text-subtle-foreground tabular-nums"
                >
                  {sequenceItemCountLabel(row.page)}
                </span>
              ) : null}
              {row.page.childCount ? (
                <span
                  data-testid="knowledge-tree-count"
                  aria-label={`${childCountLabel(row.page)} below`}
                  className="shrink-0 text-caption text-subtle-foreground tabular-nums"
                >
                  {/* Beside a sequence's item count, say what the second number counts. */}
                  {row.page.sequence ? `${childCountLabel(row.page)} below` : childCountLabel(row.page)}
                </span>
              ) : null}
              {pinned.has(row.page.id) ? (
                <IconPin tone="amber" className="size-icon-xs shrink-0" aria-label="Pinned" />
              ) : null}
              {row.page.isScope && row.page.address && row.page.address !== scopeTitle(row.page) ? (
                <span
                  data-testid="knowledge-tree-address"
                  className="max-w-1/2 min-w-0 truncate text-caption text-muted-foreground"
                >
                  {row.page.address}
                </span>
              ) : null}
            </div>
            {loadMoreRows}
          </Fragment>
        );
      })}
      {windowed && <div aria-hidden style={{ height: virtualizer.getTotalSize() - (mounted.at(-1)?.end ?? 0) }} />}
    </div>
  );
}
