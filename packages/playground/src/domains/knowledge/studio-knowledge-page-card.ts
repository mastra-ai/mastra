import type { KnowledgePageResponse, KnowledgeTreeResponse } from '@mastra/client-js';
import type { KnowledgePageCardProps } from '@mastra/playground-ui/domains/knowledge/components/KnowledgePageCard';
import { pagePath } from '@mastra/playground-ui/domains/knowledge/lib/pageAddress';
import type { KnowledgePagePayload } from '@mastra/playground-ui/domains/knowledge/pageTypes';

/** The tree route pages its children, so more to come shows as `2+`; none shows nothing. */
function childCountText(children: KnowledgeTreeResponse | undefined): string | undefined {
  if (!children?.pages.length) return undefined;
  const more = children.nextCursor ? '+' : '';
  return `${children.pages.length}${more}`;
}

/** What the hover card says about a fetched page: its label, where it lives, and how many children it has. */
export function studioPageCard(view: KnowledgePageResponse, children?: KnowledgeTreeResponse): KnowledgePageCardProps {
  const page: KnowledgePagePayload = view.page;
  const ancestors: KnowledgePagePayload[] = view.ancestors;
  const byId = new Map([...ancestors, page].map(p => [p.id, p]));
  return {
    name: page.name,
    kind: page.isScope ? (page.displayLabel ?? 'Scope') : 'Page',
    path: pagePath(page, byId) || undefined,
    childCount: childCountText(children),
  };
}

/**
 * Whether bare text like `git:abc#1` could be a Knowledge address: only when its scope type is one the
 * instance has, judged by the root scopes the explorer already lists. Anything else is never looked up.
 */
export function isDeclaredAddress(pageRef: string, roots: KnowledgeTreeResponse | undefined): boolean {
  const type = pageRef.split('#')[0]?.split(':')[0];
  return Boolean(
    type && pageRef.includes(':') && roots?.pages.some(root => root.isScope && root.address?.split(':')[0] === type),
  );
}
