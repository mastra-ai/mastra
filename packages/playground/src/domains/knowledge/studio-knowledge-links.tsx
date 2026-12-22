import type { KnowledgeTreeResponse } from '@mastra/client-js';
import { KnowledgeLinksProvider } from '@mastra/playground-ui/domains/chat/knowledge/knowledge-links';
import type { KnowledgePageTarget } from '@mastra/playground-ui/domains/chat/knowledge/knowledge-links';
import { knowledgePageHref } from '@mastra/playground-ui/domains/chat/knowledge/pinned-knowledge-data';
import type { KnowledgePageCardProps } from '@mastra/playground-ui/domains/knowledge/components/KnowledgePageCard';
import { useMastraClient } from '@mastra/react';
import { skipToken, useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { isDeclaredAddress, studioPageCard } from './studio-knowledge-page-card';
import { useKnowledgeInstances } from './use-studio-knowledge';

/**
 * Fetches the page behind a chat link, on hover. Same query key as the explorer's page query, so a page
 * already open there costs nothing. Unreadable or missing pages give no card.
 */
function useStudioPagePreview(target: KnowledgePageTarget): KnowledgePageCardProps | undefined {
  const client = useMastraClient();
  const instances = useKnowledgeInstances();
  const knowledgeKey = instances.data?.[0]?.key;
  const key = target.pageId ?? target.pageRef;
  // The same query the explorer's tree runs for its root scopes.
  const roots = useQuery({
    queryKey: ['knowledge', knowledgeKey, 'tree', null, null],
    queryFn: knowledgeKey ? async () => client.getKnowledge(knowledgeKey).tree({}) : skipToken,
    staleTime: 30_000,
  });
  const askable =
    target.pageId !== undefined || (target.pageRef !== undefined && isDeclaredAddress(target.pageRef, roots.data));
  const { data } = useQuery({
    queryKey: ['knowledge', knowledgeKey, 'page', key, null],
    queryFn: knowledgeKey && key && askable ? async () => client.getKnowledge(knowledgeKey).page(key) : skipToken,
    retry: false,
    staleTime: 30_000,
  });
  // The page route carries no child count; the tree route lists the children, paged.
  const pageId = data?.page.id;
  const children = useQuery({
    queryKey: ['knowledge', knowledgeKey, 'tree', pageId ?? null, null],
    queryFn:
      knowledgeKey && pageId ? async () => client.getKnowledge(knowledgeKey).tree({ parentId: pageId }) : skipToken,
    staleTime: 30_000,
  });
  return data ? studioPageCard(data, children.data) : undefined;
}

/** Chat links to Knowledge pages in Studio open the Knowledge page and show a hover card. */
export function StudioKnowledgeLinks({ children }: { children: ReactNode }) {
  return (
    <KnowledgeLinksProvider
      pageHref={knowledgePageHref}
      refHref={knowledgePageHref}
      usePagePreview={useStudioPagePreview}
    >
      {children}
    </KnowledgeLinksProvider>
  );
}
