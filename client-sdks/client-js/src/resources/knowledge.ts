import type {
  KnowledgeGraphScopeDenial,
  KnowledgeGraphScopeGrant,
  KnowledgePageGraph,
  KnowledgePageView,
  KnowledgeResolvedItemSchema,
  KnowledgeTreeChildren,
} from '@mastra/core/knowledge';
import type {
  KnowledgeItemLinkWindowItem,
  KnowledgePageActivityEvent,
  KnowledgePageSearchHit,
  KnowledgeSequenceItemRecord,
  KnowledgeSequenceRecord,
} from '@mastra/core/storage';
import type { ClientOptions, Serialized } from '../types';
import { createSseJsonTransform } from '../utils/stream-transforms';

import { BaseResource } from './base';

export type KnowledgeTreeResponse = Serialized<KnowledgeTreeChildren>;
/** Page facts live on `page`; `sequence` describes the separate item collection. */
export type KnowledgePageResponse = Serialized<KnowledgePageView> & {
  /**
   * Set when the page is a sequence: how it orders its items and the named item schema, resolved from Knowledge
   * config at read time. Read its items with `sequence()`. Absent from older servers.
   */
  sequence?: Pick<KnowledgeSequenceRecord, 'orderBy'> & { itemSchema: KnowledgeResolvedItemSchema | null };
};
export type KnowledgeGraphResponse = Serialized<KnowledgePageGraph> & {
  /** Declared access grants onto the scopes shown; absent from servers on an older core. */
  grants?: Array<KnowledgeGraphScopeGrant & { principalLabel?: string }>;
  /** Declared `none` rules onto the scopes shown, sent only when there are any; absent from servers on an older core. */
  denials?: Array<KnowledgeGraphScopeDenial & { principalLabel?: string }>;
};
/** How many other pages link to each page (`in`) and each page links to (`out`), by `[[ref]]` or note mention. */
export interface KnowledgeLinkCountsResponse {
  counts: Record<string, { in: number; out: number }>;
}
export interface KnowledgePageLinksResponse {
  edges: Array<{ fromPageId: string; toPageId: string; kind: 'body' | 'note'; count: number }>;
  /** The readable pages at the other ends of `edges`. */
  pages: Serialized<KnowledgePageView['page']>[];
  truncated: boolean;
}
/** The links in and out of some items on one timeline, with what sits at their other ends. */
export interface KnowledgeItemLinksResponse {
  /** Each readable asked-for item once, in the order asked; `more` per direction says more links follow. */
  items: KnowledgeItemLinkWindowItem[];
  /** The readable pages at the other ends, other than the timeline itself. */
  pages: Serialized<KnowledgePageView['page']>[];
  /** Title and type of up to 40 readable items at the other ends. */
  endItems: Array<{ pageId: string; itemId: string; title: string | null; type: string | null }>;
}
export interface KnowledgeSearchResponse {
  results: Serialized<KnowledgePageSearchHit>[];
}
export interface KnowledgeActivityResponse {
  events: Serialized<KnowledgePageActivityEvent>[];
  nextCursor?: string;
}
export interface KnowledgeSequenceResponse {
  items: Serialized<KnowledgeSequenceItemRecord>[];
  /** Null when there are no more items, and always null for a keyword search. */
  nextCursor: string | null;
}

/** One committed write the caller can read. Ids they can't read are left out; re-read what changed. */
export interface KnowledgeChangeNotice {
  kind: 'scope' | 'page' | 'note' | 'pin' | 'item';
  op: string;
  pageId?: string;
  scopeId?: string;
  at: string;
}

export interface KnowledgeInstanceSummary {
  key: string;
  id: string;
}

function query(params: Record<string, string | number | string[] | undefined>): string {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) search.append(name, String(item));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

/**
 * Read-only access to one Knowledge instance registered on the server. Reads return every page and note,
 * as the instance owner; the server's auth decides who may call them.
 *
 * @experimental Knowledge APIs are experimental and may change without notice.
 */
export class Knowledge extends BaseResource {
  constructor(
    options: ClientOptions,
    private knowledgeKey: string,
  ) {
    super(options);
  }

  private get base() {
    return `/knowledge/${encodeURIComponent(this.knowledgeKey)}`;
  }

  /** Pass cursors back unchanged. The server rechecks access on every request. One level of the page tree: the root scopes, or `parentId`'s child scopes then its child pages (paged). */
  tree(params: { parentId?: string; cursor?: string; limit?: number } = {}): Promise<KnowledgeTreeResponse> {
    return this.request(`${this.base}/tree${query(params)}`);
  }

  /** One page with its ancestors, notes, pin and references; rejects with 404 when it does not exist. */
  page(pageId: string, params: { noteCursor?: string; noteLimit?: number } = {}): Promise<KnowledgePageResponse> {
    return this.request(`${this.base}/pages/${encodeURIComponent(pageId)}${query(params)}`);
  }

  /** A bounded page graph under `rootId`, or across every root scope. */
  graph(params: { rootId?: string; maxPages?: number } = {}): Promise<KnowledgeGraphResponse> {
    return this.request(`${this.base}/graph${query(params)}`);
  }

  /** Exact link counts for up to 200 pages, over the whole store. Rejects with 501 where there is no link index. */
  linkCounts(pageIds: string[]): Promise<KnowledgeLinkCountsResponse> {
    return this.request(`${this.base}/link-counts${query({ pageId: pageIds })}`);
  }

  /** One page's links, bounded, with the pages at their other ends. Rejects with 501 where there is no link index. */
  pageLinks(pageId: string, params: { direction?: 'in' | 'out' | 'both' } = {}): Promise<KnowledgePageLinksResponse> {
    return this.request(`${this.base}/pages/${encodeURIComponent(pageId)}/links${query(params)}`);
  }

  /**
   * The links in and out of up to 20 items on one timeline page, `limit` per direction shared between the
   * items. Rejects with 404 when the page is not a readable timeline, and 501 where there is no link index.
   */
  itemLinks(pageId: string, params: { itemIds: string[]; limit?: number }): Promise<KnowledgeItemLinksResponse> {
    const search = query({ itemId: params.itemIds, limit: params.limit });
    return this.request(`${this.base}/pages/${encodeURIComponent(pageId)}/item-links${search}`);
  }

  /** Pages and notes matching `searchQuery`, optionally only within the given scope page ids. */
  search(searchQuery: string, params: { scopeIds?: string[]; limit?: number } = {}): Promise<KnowledgeSearchResponse> {
    return this.request(
      `${this.base}/search${query({ q: searchQuery, scopeId: params.scopeIds, limit: params.limit })}`,
    );
  }

  /** A newest-first page of activity, optionally for one scope or one page. */
  activity(
    params: { scopeId?: string; pageId?: string; cursor?: string; limit?: number } = {},
  ): Promise<KnowledgeActivityResponse> {
    return this.request(`${this.base}/activity${query(params)}`);
  }

  /**
   * A sequence page's items in the sequence's order (newest first on a timeline, first position first on a
   * position sequence), paged with `cursor`, narrowed to `since`/`until` (ISO date-times, timeline sequences
   * only), or item `types` and `untyped`. With `q`, the items matching those keywords
   * instead, best first and not paged. List results include tombstones unless `includeDeleted: false`.
   * Rejects with 400 for a date range on a position sequence, 404 when the
   * page is not a sequence, and 501 where the store has no sequences.
   */
  sequence(
    pageId: string,
    params: {
      itemId?: string;
      since?: string;
      until?: string;
      order?: 'desc' | 'asc';
      types?: string[];
      untyped?: boolean;
      includeDeleted?: boolean;
      q?: string;
      cursor?: string;
      limit?: number;
    } = {},
  ): Promise<KnowledgeSequenceResponse> {
    const { types, untyped, includeDeleted, ...rest } = params;
    const search = query({
      ...rest,
      type: types,
      untyped: untyped === undefined ? undefined : String(untyped),
      includeDeleted: includeDeleted === undefined ? undefined : String(includeDeleted),
    });
    return this.request(`${this.base}/pages/${encodeURIComponent(pageId)}/sequence${search}`);
  }

  /**
   * A live stream of the writes the caller can read, from when it opens until `signal` aborts. Rejects
   * when the server can't stream them (for example 501 on an older @mastra/core).
   */
  async events(params: { signal?: AbortSignal } = {}): Promise<ReadableStream<KnowledgeChangeNotice>> {
    const response: Response = await this.request(`${this.base}/events`, {
      stream: true,
      retries: 0,
      signal: params.signal,
    });
    if (!response.body) throw new Error('Response body is null');
    return response.body.pipeThrough(createSseJsonTransform<KnowledgeChangeNotice>());
  }
}
