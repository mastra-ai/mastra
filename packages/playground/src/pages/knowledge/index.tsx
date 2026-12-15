import type { KnowledgeGraphResponse } from '@mastra/client-js';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { EmptyStateArt } from '@mastra/playground-ui/components/EmptyStateArt';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { KnowledgeGraphLoader } from '@mastra/playground-ui/domains/knowledge/components/KnowledgeGraphLoader';
import { KnowledgePageExplorer } from '@mastra/playground-ui/domains/knowledge/components/KnowledgePageExplorer';
import type {
  KnowledgeExplorerSource,
  KnowledgeExplorerTimelinePage,
  KnowledgeExplorerTimelineRequest,
  KnowledgeExplorerView,
} from '@mastra/playground-ui/domains/knowledge/components/KnowledgePageExplorer';
import { SEQUENCE_PREVIEW_LIMIT } from '@mastra/playground-ui/domains/knowledge/lib/sequencePreview';
import { is401UnauthorizedError, is403ForbiddenError, is404NotFoundError } from '@mastra/playground-ui/utils/errors';
import {
  useKnowledgeItemLinks,
  useKnowledgeSequence,
  useKnowledgeSequencePreviews,
} from '@mastra/react/hooks/knowledge';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { KnowledgeSetup } from './knowledge-setup';
import { KnowledgeSequenceView } from './sequence';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { StudioLoadErrorState } from '@/domains/auth/components/studio-load-error-state';
import {
  knowledgePollInterval,
  useKnowledgeActivity,
  useKnowledgeLinkCounts,
  useKnowledgePageLinks,
  useKnowledgeInstances,
  useKnowledgeLiveUpdates,
  useKnowledgePage,
  useKnowledgePageGraph,
  useKnowledgeSearch,
  useKnowledgeLinkedPages,
  useKnowledgeTreeLevels,
} from '@/domains/knowledge/use-studio-knowledge';
import { navCrumb } from '@/domains/navigation/crumbs';

const crumbs = [navCrumb('/knowledge')];

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <PageLayout variant="page" breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}>
      <h1 className="sr-only">Knowledge</h1>
      {children}
    </PageLayout>
  );
}

function Explorer({
  knowledgeKey,
  live,
  graph,
}: {
  knowledgeKey: string;
  live: boolean;
  graph: KnowledgeGraphResponse;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedPageId = searchParams.get('page');
  const requestedView = searchParams.get('view');
  // A `?page=` link without a view opens the page.
  const view: KnowledgeExplorerView =
    requestedView === 'graph' || requestedView === 'page' || requestedView === 'tree'
      ? requestedView
      : selectedPageId
        ? 'page'
        : 'tree';
  const source = useMemo<KnowledgeExplorerSource>(
    () => ({
      usePage: (pageId, noteCursor) => useKnowledgePage(knowledgeKey, live, pageId, noteCursor),
      useSearch: query => useKnowledgeSearch(knowledgeKey, query),
      useTreeLevels: requests => useKnowledgeTreeLevels(knowledgeKey, live, requests),
      useLinkCounts: pageIds => useKnowledgeLinkCounts(knowledgeKey, live, pageIds),
      usePageLinks: pageId => useKnowledgePageLinks(knowledgeKey, pageId),
      useLinkedPages: keys => useKnowledgeLinkedPages(knowledgeKey, keys),
      useActivity: pageId => useKnowledgeActivity(knowledgeKey, live, pageId),
      renderSequence: props => (
        <KnowledgeSequenceView key={props.pageId} {...props} knowledgeKey={knowledgeKey} live={live} />
      ),
    }),
    [knowledgeKey, live],
  );
  const [previewIds, setPreviewIds] = useState<string[]>([]);
  const previewResults = useKnowledgeSequencePreviews({
    knowledgeKey,
    pageIds: previewIds,
    limit: SEQUENCE_PREVIEW_LIMIT,
  });
  const sequencePreviews = {
    states: new Map(previewIds.map((id, index) => [id, previewResults[index]])),
    onIdsChange: setPreviewIds,
  };
  const timelineCard = useTimelineCard(knowledgeKey, live);
  // Chat cards link pages by the reference a tool named them with (`site:mastra#pricing`); the server reads
  // the page by it, and the URL then switches to the page's id so the tree and graph can mark it.
  const selectedPageById = useKnowledgePage(knowledgeKey, live, selectedPageId).data?.page.id;
  useEffect(() => {
    if (!selectedPageById || !selectedPageId || selectedPageById === selectedPageId) return;
    setSearchParams(
      current => {
        const next = new URLSearchParams(current);
        next.set('page', selectedPageById);
        return next;
      },
      { replace: true },
    );
  }, [selectedPageById, selectedPageId, setSearchParams]);
  // Opening a page sets `page` then `view` in one tick. react-router builds each update from the params of
  // the last render, so the changes are merged here until the URL catches up.
  const pending = useRef<URLSearchParams | null>(null);
  useEffect(() => {
    pending.current = null;
  }, [searchParams]);
  // A null value drops the param: an empty-canvas click clears `page`.
  const update = (name: string, value: string | null, also?: Record<string, string | null>) => {
    const next = new URLSearchParams(pending.current ?? searchParams);
    for (const [key, val] of Object.entries({ [name]: value, ...also })) {
      if (val === null) next.delete(key);
      else next.set(key, val);
    }
    pending.current = next;
    setSearchParams(next);
  };
  return (
    <KnowledgePageExplorer
      graph={graph}
      source={source}
      selectedPageId={selectedPageId}
      selectedItemId={searchParams.get('item')}
      // `item` names one item of the page, from a `[[page@itemId]]` link; any other selection drops it.
      onSelect={(pageId, itemId) => update('page', pageId, { item: itemId ?? null })}
      view={view}
      onViewChange={next => update('view', next)}
      sequencePreviews={sequencePreviews}
      timelineCard={timelineCard}
    />
  );
}

/** Rows on the graph's timeline card. */
const TIMELINE_CARD_ITEMS = 5;

/** Reads the page of the selected timeline the explorer asks for, then the links of exactly those items. */
function useTimelineCard(knowledgeKey: string, live: boolean) {
  const [request, setRequest] = useState<KnowledgeExplorerTimelineRequest | null>(null);
  const [items] = useKnowledgeSequence({
    knowledgeKey,
    pageId: request?.pageId ?? '',
    refetchInterval: knowledgePollInterval(live),
    requests: request
      ? [{ limit: TIMELINE_CARD_ITEMS, includeDeleted: false, ...(request.cursor ? { cursor: request.cursor } : {}) }]
      : [],
  });
  const itemIds = useMemo(() => items?.data?.items.map(item => item.id) ?? [], [items?.data]);
  const links = useKnowledgeItemLinks({
    knowledgeKey,
    pageId: request?.pageId,
    itemIds,
    refetchInterval: knowledgePollInterval(live),
  });
  const data = useMemo<KnowledgeExplorerTimelinePage | undefined>(() => {
    if (!request || !items?.data) return undefined;
    const titles = new Map(links.data?.endItems.map(end => [`${end.pageId}@${end.itemId}`, end.title]));
    const title = (pageId: string, itemId: string | null) =>
      itemId ? (titles.get(`${pageId}@${itemId}`) ?? null) : null;
    return {
      pageId: request.pageId,
      items: items.data.items.map(item => ({
        id: item.id,
        title: item.title,
        type: item.type,
        occurredAt: item.occurredAt,
      })),
      nextCursor: items.data.nextCursor,
      links: (links.data?.items ?? []).flatMap(item => [
        ...item.out.edges.map(edge => ({
          itemId: item.itemId,
          direction: 'out' as const,
          pageId: edge.to.pageId,
          endItemId: edge.to.itemId,
          endTitle: title(edge.to.pageId, edge.to.itemId),
          count: edge.count,
        })),
        ...item.in.edges.map(edge => ({
          itemId: item.itemId,
          direction: 'in' as const,
          pageId: edge.from.pageId,
          endItemId: edge.from.itemId,
          endTitle: title(edge.from.pageId, edge.from.itemId),
          count: edge.count,
        })),
      ]),
      // Each item lists at most 20 links a way; past that its row count is a lower bound.
      moreLinks: (links.data?.items ?? []).flatMap(item => [
        ...(item.in.more ? [{ itemId: item.itemId, direction: 'in' as const }] : []),
        ...(item.out.more ? [{ itemId: item.itemId, direction: 'out' as const }] : []),
      ]),
      // A failed refetch keeps the links it already has; only links never read are unavailable.
      linksFailed: links.isError && !links.data,
    };
  }, [request, items?.data, links.data, links.isError]);
  return {
    state: {
      data,
      isPending: !items || items.isPending || (itemIds.length > 0 && links.isPending),
      // Only a failed item read fails the card; without links the items still list and the card says links failed.
      isError: !!items?.isError,
      error: items?.error ?? null,
    },
    onRequestChange: setRequest,
  };
}

export default function KnowledgePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const instances = useKnowledgeInstances();
  const knowledgeKey = searchParams.get('instance') ?? instances.data?.[0]?.key;
  const live = useKnowledgeLiveUpdates(knowledgeKey);
  const graph = useKnowledgePageGraph(knowledgeKey, live);

  const error = instances.error ?? graph.error;
  // An ended session or a revoked permission hides even what already loaded: the person must act on it.
  if (error && (is401UnauthorizedError(error) || is403ForbiddenError(error))) {
    return (
      <Shell>
        <StudioLoadErrorState title="Failed to load Knowledge" error={error} resource="knowledge" art="knowledge" />
      </Shell>
    );
  }
  // The Knowledge routes are opt-in, so a server that has not registered them 404s. A failed refetch
  // with instances already loaded keeps the explorer, like a failed graph poll does.
  if (instances.error && !instances.data && is404NotFoundError(instances.error)) {
    return (
      <Shell>
        <KnowledgeSetup />
      </Shell>
    );
  }
  if (instances.error && !instances.data) {
    return (
      <Shell>
        <StudioLoadErrorState
          title="Failed to load Knowledge"
          error={instances.error}
          resource="knowledge"
          art="knowledge"
          onRetry={() => void instances.refetch()}
          retrying={instances.isRefetching}
        />
      </Shell>
    );
  }
  if (instances.data && instances.data.length === 0) {
    // With auth the list holds only the instances this caller can read, so empty may mean no access.
    return (
      <Shell>
        <KnowledgeSetup
          title="No Knowledge instances"
          description="None are registered on this server, or you don't have access to any."
        />
      </Shell>
    );
  }

  return (
    <Shell>
      <div className="flex h-full min-h-0 flex-1 flex-col gap-3">
        {instances.data && instances.data.length > 1 ? (
          <select
            aria-label="Knowledge instance"
            className="text-ui-md h-8 w-fit rounded border border-border bg-card px-2"
            value={knowledgeKey}
            onChange={event => setSearchParams(new URLSearchParams({ instance: event.target.value }))}
          >
            {instances.data.map(instance => (
              <option key={instance.key} value={instance.key}>
                {instance.key}
              </option>
            ))}
          </select>
        ) : null}
        {!knowledgeKey || graph.isPending ? (
          <KnowledgeGraphLoader />
        ) : !graph.data ? (
          <StudioLoadErrorState
            title="Failed to load Knowledge"
            error={graph.error}
            resource="knowledge"
            art="knowledge"
            onRetry={() => void graph.refetch()}
            retrying={graph.isRefetching}
          />
        ) : graph.data.pages.length === 0 ? (
          <EmptyState
            variant="fill"
            layout="split"
            iconSlot={<EmptyStateArt name="knowledge" />}
            titleSlot="No pages yet"
            descriptionSlot="Agents add pages and notes to Knowledge as they run. They will appear here."
          />
        ) : (
          <Explorer knowledgeKey={knowledgeKey} live={live} graph={graph.data} />
        )}
      </div>
    </Shell>
  );
}
