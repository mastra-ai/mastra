import { FOCUS_LINK_CAP } from '@mastra/playground-ui/domains/knowledge/components/KnowledgePageExplorer';
import type { KnowledgeExplorerSequenceViewProps } from '@mastra/playground-ui/domains/knowledge/components/KnowledgePageExplorer';
import { KnowledgeSequenceItems } from '@mastra/playground-ui/domains/knowledge/components/KnowledgeSequenceItems';
import type { KnowledgeSequenceTypeFilter } from '@mastra/playground-ui/domains/knowledge/components/KnowledgeSequenceItems';
import { bodyLinkRefs, knowledgePageRefIndex } from '@mastra/playground-ui/domains/knowledge/lib/pageRefs';
import type { KnowledgePagePayload } from '@mastra/playground-ui/domains/knowledge/pageTypes';
import { useKnowledgeSequence } from '@mastra/react/hooks/knowledge';
import type { KnowledgeSequenceRequest } from '@mastra/react/hooks/knowledge';
import { useMemo, useState } from 'react';
import { knowledgePollInterval, useKnowledgeLinkedPages } from '@/domains/knowledge/use-studio-knowledge';

/** A `datetime-local` value is local time without a zone; the server wants an ISO time with one. */
function isoFromLocal(value: string): string | undefined {
  if (!value) return undefined;
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? undefined : time.toISOString();
}

export function KnowledgeSequenceView({
  knowledgeKey,
  live,
  pageId,
  info,
  onOpenPage,
  onPageClick,
  knownPages,
  focusItemId,
}: KnowledgeExplorerSequenceViewProps & { knowledgeKey: string; live: boolean }) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [reversed, setReversed] = useState(false);
  const [typeFilter, setTypeFilter] = useState<KnowledgeSequenceTypeFilter>({ kind: 'all' });
  const [query, setQuery] = useState('');
  const [cursors, setCursors] = useState<string[]>([]);
  const position = info.orderBy === 'position';

  const filters = useMemo<Omit<KnowledgeSequenceRequest, 'cursor'>>(() => {
    const next: Omit<KnowledgeSequenceRequest, 'cursor'> = {};
    // The sequence's own order unless reversed.
    if (reversed) next.order = position ? 'desc' : 'asc';
    const since = position ? undefined : isoFromLocal(from);
    const until = position ? undefined : isoFromLocal(to);
    if (since) next.since = since;
    if (until) next.until = until;
    if (typeFilter.kind === 'type') next.types = [typeFilter.type];
    if (typeFilter.kind === 'untyped') next.untyped = true;
    if (query) next.q = query;
    return next;
  }, [from, to, reversed, typeFilter, query, position]);
  const requests = useMemo(() => [filters, ...cursors.map(cursor => ({ ...filters, cursor }))], [filters, cursors]);
  const results = useKnowledgeSequence({
    knowledgeKey,
    pageId,
    requests,
    refetchInterval: knowledgePollInterval(live),
  });
  // Polling can move the boundary of any loaded page. Reanchor the following request before
  // displaying it, then rebuild later pages from that response rather than keeping stale cursors.
  for (let index = 0; index < cursors.length; index++) {
    const previous = results[index]?.data;
    if (!previous) break;
    if (previous.nextCursor !== cursors[index]) {
      setCursors(
        previous.nextCursor
          ? [...cursors.slice(0, index), previous.nextCursor, ...cursors.slice(index + 1)]
          : cursors.slice(0, index),
      );
      break;
    }
  }
  // Only the pages loaded without a gap show, so a cached later page never sits past a missing one.
  let loaded = 0;
  while (loaded < results.length && results[loaded]?.data) loaded++;
  const items = results.slice(0, loaded).flatMap(result => result.data?.items ?? []);
  const focusedOutsideList = !!focusItemId && !items.some(item => item.id === focusItemId);
  const focusedRequests = useMemo(
    () => (focusedOutsideList && focusItemId ? [{ itemId: focusItemId }] : []),
    [focusedOutsideList, focusItemId],
  );
  const [focused] = useKnowledgeSequence({
    knowledgeKey,
    pageId,
    requests: focusedRequests,
    refetchInterval: knowledgePollInterval(live),
  });
  const linkedItems = [...items, ...(focused?.data?.items ?? [])];
  const failed = loaded > 0 && results[loaded]?.isError ? results[loaded] : undefined;
  const refKeys = onPageClick
    ? [
        ...new Set(
          linkedItems
            .flatMap(item => (item.body ? bodyLinkRefs(item.body).map(ref => ref.trim()) : []))
            // A `[[page@itemId]]` ref also asks for its page, since no page answers to the whole ref.
            .flatMap(ref => (ref.lastIndexOf('@') > 0 ? [ref, ref.slice(0, ref.lastIndexOf('@'))] : [ref])),
        ),
      ]
        .filter(
          ref =>
            ref.includes(':') ||
            /^[0-9A-Z]{26}$/.test(ref) ||
            /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ref),
        )
        .slice(0, FOCUS_LINK_CAP * 2)
    : [];
  const linkedStates = useKnowledgeLinkedPages(knowledgeKey, refKeys);
  // Each answer's update time, so a page renamed under the same id rebuilds the index.
  const linkedSignature = refKeys.map((key, i) => `${key}=${linkedStates[i]?.dataUpdatedAt ?? 0}`).join('|');
  const links = useMemo(() => {
    if (!onPageClick) return undefined;
    const byKey = new Map<string, KnowledgePagePayload>();
    refKeys.forEach((key, i) => {
      const page = linkedStates[i]?.data?.page;
      if (page) byKey.set(key, page);
    });
    return { index: knowledgePageRefIndex([...(knownPages?.values() ?? []), ...byKey.values()], byKey), onPageClick };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- states are new arrays each render; the signature changes whenever a linked page's answer does
  }, [linkedSignature, onPageClick, knownPages]);
  const next = loaded === results.length ? results[loaded - 1]?.data?.nextCursor : undefined;

  // Any filter change starts the list again from its first page.
  const refilter =
    <T,>(set: (value: T) => void) =>
    (value: T) => {
      setCursors([]);
      set(value);
    };

  const loadLabel = position ? 'Load more items' : filters.order === 'asc' ? 'Load newer items' : 'Load older items';

  return (
    <KnowledgeSequenceItems.Root>
      <KnowledgeSequenceItems.Schema info={info} />
      <KnowledgeSequenceItems.Filters
        info={info}
        from={from}
        to={to}
        reversed={reversed}
        typeFilter={typeFilter}
        query={query}
        onQueryChange={refilter(setQuery)}
        onFromChange={refilter(setFrom)}
        onToChange={refilter(setTo)}
        onReverse={() => refilter(setReversed)(!reversed)}
        onTypeChange={refilter(setTypeFilter)}
      />
      {focusedOutsideList && (
        <section aria-label="Selected item">
          <KnowledgeSequenceItems.List
            items={focused?.data?.items ?? []}
            info={info}
            onOpenPage={onOpenPage}
            links={links}
            isPending={focused?.isPending}
            isError={focused?.isError}
            error={focused?.error}
            focusItemId={focusItemId}
          />
        </section>
      )}
      <KnowledgeSequenceItems.List
        items={items}
        info={info}
        onOpenPage={onOpenPage}
        links={links}
        isPending={results[0]?.isPending}
        isError={results[0]?.isError}
        error={results[0]?.error}
        query={query}
        focusItemId={focusItemId}
      />
      <KnowledgeSequenceItems.Pagination
        error={failed ? (failed.error ?? new Error('Failed to load more items')) : null}
        onRetry={() => void failed?.refetch()}
        hasMore={Boolean(next)}
        onLoadMore={() => {
          if (next) setCursors(current => [...current, next]);
        }}
        loadLabel={loadLabel}
      />
    </KnowledgeSequenceItems.Root>
  );
}
