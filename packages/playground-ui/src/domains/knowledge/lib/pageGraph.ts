/**
 * Pure page-graph logic for the schema-4 explorer: parent links plus resolved
 * mentions and body links between loaded pages → React Flow nodes and edges. Every scope is
 * one size and every page another, so a circle's size says what it is and its
 * name always fits inside.
 */

import type { Edge, Node } from '@xyflow/react';

import type {
  KnowledgePageEdge,
  KnowledgePagePayload,
  KnowledgeScopeDenialPayload,
  KnowledgeScopeGrantPayload,
} from '../pageTypes';

/**
 * Edges among loaded, live pages: a parent edge for every loaded parent, and
 * the given mention and body-link edges merged per kind and source → target
 * (counts summed). Self links and edges to unloaded pages are dropped.
 */
export function pageGraphEdges(
  pages: KnowledgePagePayload[],
  linkEdges: KnowledgePageEdge[] = [],
): KnowledgePageEdge[] {
  const live = new Set(pages.filter(page => !page.deletedAt && !page.mergedInto).map(page => page.id));
  const edges: KnowledgePageEdge[] = [];
  for (const page of pages) {
    if (live.has(page.id) && page.parentId && page.parentId !== page.id && live.has(page.parentId)) {
      edges.push({ source: page.parentId, target: page.id, kind: 'parent' });
    }
  }
  const links = new Map<string, KnowledgePageEdge>();
  for (const edge of linkEdges) {
    if ((edge.kind !== 'mention' && edge.kind !== 'link') || edge.source === edge.target) continue;
    if (!live.has(edge.source) || !live.has(edge.target)) continue;
    const key = `${edge.kind}\u0000${edge.source}\u0000${edge.target}`;
    const existing = links.get(key);
    const count = edge.count ?? 1;
    if (existing) existing.count = (existing.count ?? 1) + count;
    else links.set(key, { source: edge.source, target: edge.target, kind: edge.kind, count });
  }
  return [...edges, ...links.values()];
}

/** Id of the placeholder circle for a declared principal that has no scope page yet. */
export function unplacedScopeId(address: string): string {
  return `unplaced:${address}`;
}

/**
 * Grants and `none` rules as graph pages and edges. One from a principal with a loaded scope page draws from
 * that page; one whose principal has no scope page yet draws from a placeholder scope (one per address), so
 * a role nobody has written to still shows what it can reach or is kept out of. Ones onto unloaded targets
 * are dropped. A denial wins over a grant between the same two scopes, as it does at run time.
 */
export function grantGraph(
  pages: KnowledgePagePayload[],
  grants: readonly KnowledgeScopeGrantPayload[] = [],
  denials: readonly KnowledgeScopeDenialPayload[] = [],
): { placeholders: KnowledgePagePayload[]; edges: KnowledgePageEdge[] } {
  const live = new Set(pages.filter(page => !page.deletedAt && !page.mergedInto).map(page => page.id));
  const placeholders = new Map<string, KnowledgePagePayload>();
  const edges = new Map<string, KnowledgePageEdge>();
  const sourceOf = (rule: { principal: string; principalId?: string; principalLabel?: string; target: string }) => {
    if (!live.has(rule.target)) return null;
    if (rule.principalId) return live.has(rule.principalId) ? rule.principalId : null;
    const source = unplacedScopeId(rule.principal);
    if (!placeholders.has(source)) placeholders.set(source, placeholderScope(source, rule));
    return source;
  };
  for (const grant of grants) {
    const source = sourceOf(grant);
    if (!source || source === grant.target) continue;
    edges.set(`${source}\u0000${grant.target}`, { source, target: grant.target, kind: 'grant', role: grant.role });
  }
  for (const denial of denials) {
    const source = sourceOf(denial);
    if (!source || source === denial.target) continue;
    edges.set(`${source}\u0000${denial.target}`, { source, target: denial.target, kind: 'denial' });
  }
  return { placeholders: [...placeholders.values()], edges: [...edges.values()] };
}

function placeholderScope(id: string, rule: { principal: string; principalLabel?: string }): KnowledgePagePayload {
  const nobody = { author: '' };
  return {
    id,
    scopeId: id,
    parentId: null,
    isScope: true,
    address: rule.principal,
    displayLabel: rule.principalLabel,
    position: '',
    name: rule.principal,
    version: 0,
    createdBy: nobody,
    updatedBy: nobody,
    createdAt: '',
    updatedAt: '',
  };
}

/** The page plus every page one edge away from it, either direction. */
export function pageNeighbourIds(pageId: string, edges: KnowledgePageEdge[]): Set<string> {
  const ids = new Set([pageId]);
  for (const edge of edges) {
    if (edge.source === pageId) ids.add(edge.target);
    if (edge.target === pageId) ids.add(edge.source);
  }
  return ids;
}

/** Circle diameters: big enough for a kind label and three lines of name. */
export const KNOWLEDGE_SCOPE_SIZE = 124;
export const KNOWLEDGE_PAGE_SIZE = 108;

export type PageFlowNode = Node<{
  page: KnowledgePagePayload;
  size: number;
  selected: boolean;
}>;

export type PageFlowEdge = Edge<{ kind: KnowledgePageEdge['kind']; count: number; role?: KnowledgePageEdge['role'] }>;

/** Converts pages and their edges to React Flow elements; positions are left to the layout. */
export function toPageFlow(
  pages: KnowledgePagePayload[],
  edges: KnowledgePageEdge[],
  selectedId?: string | null,
): { nodes: PageFlowNode[]; edges: PageFlowEdge[] } {
  const nodes = pages
    .filter(page => !page.deletedAt && !page.mergedInto)
    .map((page): PageFlowNode => {
      return {
        id: page.id,
        type: 'page',
        position: { x: 0, y: 0 },
        data: {
          page,
          size: page.isScope ? KNOWLEDGE_SCOPE_SIZE : KNOWLEDGE_PAGE_SIZE,
          selected: page.id === selectedId,
        },
      };
    });
  return {
    nodes,
    edges: edges.map(
      (edge): PageFlowEdge => ({
        id: `${edge.kind}:${edge.source}->${edge.target}`,
        source: edge.source,
        target: edge.target,
        data: { kind: edge.kind, count: edge.count ?? 1, ...(edge.role ? { role: edge.role } : {}) },
      }),
    ),
  };
}
