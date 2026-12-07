import type {
  KnowledgePage,
  KnowledgePageBodyLink,
  KnowledgeReadScope,
  KnowledgeStorage,
} from '../storage/domains/knowledge';
import {
  KnowledgeUnsupportedCapabilityError,
  knowledgeLinkRefKey,
  MAX_KNOWLEDGE_MOVE_PAGES,
  MAX_KNOWLEDGE_PAGE_BODY_LINKS,
  MAX_KNOWLEDGE_PAGE_LINK_REF_LENGTH,
  MAX_KNOWLEDGE_PAGE_LIST_LIMIT,
  parseKnowledgePageRef,
} from '../storage/domains/knowledge';

const WIKILINK = /\[\[([^\]]+)\]\]/g;
// Code is shown as written, so a `[[ref]]` inside it is not a link (as the explorer renders it).
// A closing fence repeats the opening fence's character at least as many times.
const FENCED_CODE = /^((`|~)\2{2,})[^\n]*\n[\s\S]*?(?:^\1\2*[ \t]*$|(?![\s\S]))/gm;
const INLINE_CODE = /(`+)[\s\S]*?\1/g;
const LIST_PAGE = 100;

/** The `[[ref]]`s in a markdown body outside code, trimmed, with how many times each appears. */
export function knowledgeBodyLinkRefs(body: string | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  if (!body) return counts;
  const prose = body.replace(FENCED_CODE, '').replace(INLINE_CODE, '');
  for (const match of prose.matchAll(WIKILINK)) {
    const ref = match[1]!.trim();
    if (!ref) continue;
    if (!counts.has(ref) && counts.size >= MAX_KNOWLEDGE_PAGE_BODY_LINKS) continue;
    counts.set(ref, (counts.get(ref) ?? 0) + 1);
  }
  return counts;
}

/**
 * Resolves body `[[ref]]`s the way `run.page(ref)` does (id, `scope#key/key` path, scope address,
 * unique name), but over the whole store: the index must not depend on who wrote the body, and reads
 * gate every link by the reader's scopes. A name resolves to the one live page with that name in the
 * source page's home scope, else to the one in the whole store; an ambiguous name stays unresolved.
 * Ids and scope addresses are looked up in one batch per call, and answers are kept for the
 * resolver's life, so pages re-synced together share their lookups.
 */
class BodyLinkResolver {
  readonly #storage: KnowledgeStorage;
  readonly #read: KnowledgeReadScope;
  readonly #answers = new Map<string, string | null>();
  /** Refs looked up in the store so far (answers reused from earlier calls don't count). */
  looked = 0;

  /** `read` limits what refs can resolve to; the link index resolves over every page. */
  constructor(storage: KnowledgeStorage, read: KnowledgeReadScope = 'all') {
    this.#storage = storage;
    this.#read = read;
  }

  async resolve(refs: string[], homeScopeId: string): Promise<Map<string, string | null>> {
    const keyOf = (ref: string) => `${homeScopeId}\u0000${ref}`;
    const pending = [...new Set(refs)].filter(ref => !this.#answers.has(keyOf(ref)));
    this.looked += pending.length;
    const answer = (ref: string, id: string | null) => this.#answers.set(keyOf(ref), id);

    const remaining: string[] = [];
    if (pending.length) {
      const byId = new Set((await this.#storage.getPages({ ids: pending, read: this.#read })).map(page => page.id));
      for (const ref of pending) {
        if (byId.has(ref)) answer(ref, ref);
        else remaining.push(ref);
      }
    }

    const paths = new Map<string, ReturnType<typeof parseKnowledgePageRef>>();
    const addresses = new Set<string>();
    for (const ref of remaining) {
      if (ref.indexOf('#') > 0) {
        const parsed = parseKnowledgePageRef(ref);
        paths.set(ref, parsed);
        if (parsed) addresses.add(parsed.scope);
      } else {
        addresses.add(ref);
      }
    }
    const scopes = new Map<string, string>();
    if (addresses.size) {
      for (const scope of await this.#storage.getScopesByAddress([...addresses])) {
        if (!scope.deletedAt && scope.address) scopes.set(scope.address, scope.id);
      }
      if (this.#read !== 'all' && scopes.size) {
        const readable = new Set(
          (await this.#storage.getPages({ ids: [...scopes.values()], read: this.#read })).map(page => page.id),
        );
        for (const [address, id] of scopes) if (!readable.has(id)) scopes.delete(address);
      }
    }

    for (const ref of remaining) {
      if (paths.has(ref)) {
        const parsed = paths.get(ref);
        const scopeId = parsed && scopes.get(parsed.scope);
        const page = scopeId
          ? await this.#storage.getPageByPath({ scopeId, path: parsed.path, read: this.#read })
          : null;
        answer(ref, page?.id ?? null);
        continue;
      }
      const scopeId = scopes.get(ref);
      if (scopeId) {
        answer(ref, scopeId);
        continue;
      }
      const inHome = await this.#storage.findPagesByName({
        name: ref,
        read: this.#read,
        scopeId: homeScopeId,
        limit: 2,
      });
      if (inHome.length) {
        answer(ref, inHome.length === 1 ? inHome[0]!.id : null);
        continue;
      }
      const anywhere = await this.#storage.findPagesByName({ name: ref, read: this.#read, limit: 2 });
      answer(ref, anywhere.length === 1 ? anywhere[0]!.id : null);
    }

    return new Map(refs.map(ref => [ref, this.#answers.get(keyOf(ref)) ?? null]));
  }
}

/** Rewrites a page's body-link rows from its current body; a deleted page keeps none. */
export async function syncKnowledgePageBodyLinks(
  storage: KnowledgeStorage,
  page: KnowledgePage,
  resolver = new BodyLinkResolver(storage),
): Promise<void> {
  // Refs that share a match key (differ only in case or spacing) share one row, resolved as first written.
  const byKey = new Map<string, { ref: string; count: number }>();
  if (!page.deletedAt) {
    for (const [ref, count] of knowledgeBodyLinkRefs(page.body)) {
      const key = knowledgeLinkRefKey(ref);
      if (key.length > MAX_KNOWLEDGE_PAGE_LINK_REF_LENGTH) continue;
      const entry = byKey.get(key);
      if (entry) entry.count += count;
      else byKey.set(key, { ref, count });
    }
  }
  const entries = [...byKey];
  const resolved = await resolver.resolve(
    entries.map(([, { ref }]) => ref),
    page.scopeId,
  );
  const links: KnowledgePageBodyLink[] = entries.map(([key, { ref, count }]) => ({
    ref: key,
    toPageId: resolved.get(ref) ?? null,
    count,
  }));
  await storage.replacePageBodyLinks({ pageId: page.id, links });
}

/** The ref keys a page answers to now: its id, name, scope address and `scope#key/key` path. */
async function pageRefKeys(storage: KnowledgeStorage, page: KnowledgePage): Promise<string[]> {
  const parents =
    !page.isScope && page.key && page.parentId
      ? await storage.getPageParents({ parentId: page.parentId, read: 'all' })
      : [];
  return refKeysOf(page, parents);
}

/** {@link pageRefKeys} from the page's parents as `getPageParents` gives them. */
function refKeysOf(page: KnowledgePage, parents: KnowledgePage[]): string[] {
  const keys = [knowledgeLinkRefKey(page.id), knowledgeLinkRefKey(page.name)];
  if (page.isScope) {
    if (page.address) keys.push(knowledgeLinkRefKey(page.address));
    return keys;
  }
  if (!page.key || !page.parentId) return keys;
  const path: string[] = [];
  for (const current of [page, ...parents]) {
    if (current.isScope) {
      if (current.address) keys.push(knowledgeLinkRefKey(`${current.address}#${path.join('/')}`));
      return keys;
    }
    if (!current.key || !current.parentId) return keys;
    path.unshift(current.key);
  }
  return keys;
}

/**
 * The page and its live ordinary descendants, breadth first, at most `max` + 1: reading stops once
 * the tree passes `max`, so a caller refusing a tree that large never reads the rest of it.
 */
export async function knowledgeSubtree(
  storage: KnowledgeStorage,
  root: KnowledgePage,
  max = MAX_KNOWLEDGE_MOVE_PAGES,
): Promise<KnowledgePage[]> {
  const pages = [root];
  for (let index = 0; index < pages.length && pages.length <= max; index++) {
    let cursor: string | undefined;
    do {
      const result = await storage.listChildPages({
        parentId: pages[index]!.id,
        read: 'all',
        cursor,
        limit: LIST_PAGE,
      });
      pages.push(...result.pages);
      cursor = result.nextCursor;
    } while (cursor && pages.length <= max);
  }
  return pages.slice(0, max + 1);
}

/**
 * Most linking pages one write re-resolves. Past it, or once a write has looked up
 * {@link MAX_KNOWLEDGE_PAGE_BODY_LINKS} refs, the rest keep their links as they were until they are
 * next written or `knowledge.reindexLinks()` runs; the write reports how many it left.
 */
export const MAX_KNOWLEDGE_LINK_REFRESH_SOURCES = 100;

/**
 * Most linking pages a page-tree delete or a move re-resolves, in chunks of
 * {@link MAX_KNOWLEDGE_LINK_REFRESH_SOURCES}, each chunk with its own
 * {@link MAX_KNOWLEDGE_PAGE_BODY_LINKS} lookups. A tree changes many paths at once, so it gets a
 * larger budget than a one-page write.
 */
export const MAX_KNOWLEDGE_TREE_LINK_REFRESH_SOURCES = 5_000;

/**
 * Most same-named pages a write checks for links its page made ambiguous or took over: one under the
 * store's page list limit, so a full page means there may be more. Past it, links to the rest keep
 * their targets until `knowledge.reindexLinks()` runs; the write reports it.
 */
export const MAX_KNOWLEDGE_LINK_REFRESH_NAMESAKES = MAX_KNOWLEDGE_PAGE_LIST_LIMIT - 1;

/**
 * Most linking pages one batched {@link repairKnowledgeLinks} re-resolves by default, in chunks of
 * {@link MAX_KNOWLEDGE_LINK_REFRESH_SOURCES}; it hands back the rest for the caller to repair later.
 */
export const MAX_KNOWLEDGE_LINK_REPAIR_SOURCES = 1_000;

/**
 * A link refresh that landed but stopped at {@link MAX_KNOWLEDGE_LINK_REFRESH_SOURCES} linking pages
 * or {@link MAX_KNOWLEDGE_LINK_REFRESH_NAMESAKES} namesakes: the rest keep their links until they're
 * next written or `knowledge.reindexLinks()` runs.
 */
export class KnowledgeLinkRefreshIncompleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KnowledgeLinkRefreshIncompleteError';
  }
}

/**
 * The pages whose body links may resolve differently now that `affected` answer to what they do:
 * an unresolved link by a ref one of them answers to, a link resolved to one of them, and a link
 * resolved to a namesake by one of `names`. A namesake's other linkers name it by id or path, which
 * a name can't change, so they are left out (an importer re-creating a site's pages would otherwise
 * re-resolve every page linking to the old copies, on every flush). A store with
 * `listPageBodyLinkSourcesByRef` tells them apart from its link index; otherwise their bodies are
 * read once to tell, and a linker with no live page stays in: it keeps no links. `read` holds the
 * namesake linkers' pages read that way.
 */
async function linkSources(
  storage: KnowledgeStorage,
  input: { refs: Set<string>; affected: KnowledgePage[]; names: Set<string>; namesakes: Set<string> },
  maxReads: number,
): Promise<{ ids: string[]; read: Map<string, KnowledgePage> }> {
  const own = new Set(input.affected.map(page => page.id));
  const ids = new Set(await storage.listPageBodyLinkSources({ refs: [...input.refs], toPageIds: [...own] }));
  const read = new Map<string, KnowledgePage>();
  const others = [...input.namesakes].filter(id => !own.has(id));
  if (!others.length) return { ids: [...ids], read };
  const nameKeys = new Set([...input.names].map(name => knowledgeLinkRefKey(name)));
  if (storage.listPageBodyLinkSourcesByRef) {
    if (!nameKeys.size) return { ids: [...ids], read };
    for (const id of await storage.listPageBodyLinkSourcesByRef({ refs: [...nameKeys], toPageIds: others }))
      ids.add(id);
    return { ids: [...ids], read };
  }
  // Without the index, bodies are read to tell name linkers apart, but only when they fit in what
  // the caller would read anyway (`maxReads` with the other sources). Past it they all count as
  // sources unread, as before the filter, so the caller's source limit reports or defers them.
  const candidates = (await storage.listPageBodyLinkSources({ toPageIds: others })).filter(id => !ids.has(id));
  if (!candidates.length) return { ids: [...ids], read };
  if (candidates.length > maxReads - ids.size) {
    for (const id of candidates) ids.add(id);
    return { ids: [...ids], read };
  }
  for (let i = 0; i < candidates.length; i += MAX_KNOWLEDGE_LINK_REFRESH_SOURCES) {
    for (const page of await storage.getPages({
      ids: candidates.slice(i, i + MAX_KNOWLEDGE_LINK_REFRESH_SOURCES),
      read: 'all',
    })) {
      read.set(page.id, page);
    }
  }
  for (const id of candidates) {
    const page = read.get(id);
    if (!page || page.deletedAt) {
      ids.add(id);
      continue;
    }
    for (const ref of knowledgeBodyLinkRefs(page.body).keys()) {
      if (nameKeys.has(knowledgeLinkRefKey(ref))) {
        ids.add(id);
        break;
      }
    }
  }
  return { ids: [...ids], read };
}

/**
 * Re-resolves the pages whose body links one of `pages` or names a ref one of them answers to now,
 * after they were created, renamed, moved, merged or deleted, in page id order up to `maxSources`
 * (default {@link MAX_KNOWLEDGE_LINK_REFRESH_SOURCES}), in chunks of that many. With
 * `withDescendants`, the pages' subtrees count too (their paths changed with them). Throws after the
 * update when it left linking pages out, so the caller's {@link updateKnowledgeLinks} reports it.
 */
export async function refreshKnowledgeLinksTo(
  storage: KnowledgeStorage,
  pages: KnowledgePage[],
  options: { withDescendants?: boolean; maxSources?: number; formerNames?: string[] } = {},
): Promise<void> {
  const maxSources = options.maxSources ?? MAX_KNOWLEDGE_LINK_REFRESH_SOURCES;
  const affected = options.withDescendants
    ? (await Promise.all(pages.map(page => knowledgeSubtree(storage, page)))).flat()
    : pages;
  const refs = new Set<string>();
  const names = new Set<string>();
  // A renamed page frees its former name: a link by it left unresolved by the tie may now resolve.
  for (const name of options.formerNames ?? []) refs.add(knowledgeLinkRefKey(name));
  for (const page of affected) {
    // A removed page still frees its name: a link left unresolved by the tie may now resolve.
    for (const key of await pageRefKeys(storage, page)) refs.add(key);
    if (!page.deletedAt) names.add(page.name);
  }
  // A page that now answers to a name can make a link by that name to another page ambiguous, or
  // claim it from another scope. Those links are stored resolved, so find them by their target.
  const crowded: string[] = [];
  const namesakes = new Set<string>();
  for (const name of names) {
    const found = await storage.findPagesByName({
      name,
      read: 'all',
      limit: MAX_KNOWLEDGE_LINK_REFRESH_NAMESAKES + 1,
    });
    if (found.length > MAX_KNOWLEDGE_LINK_REFRESH_NAMESAKES) crowded.push(`"${name}"`);
    for (const namesake of found.slice(0, MAX_KNOWLEDGE_LINK_REFRESH_NAMESAKES)) namesakes.add(namesake.id);
  }
  const found = await linkSources(storage, { refs, affected, names, namesakes }, maxSources);
  const sources = found.ids.sort();
  const crowdedError = () =>
    new KnowledgeLinkRefreshIncompleteError(
      `More than ${MAX_KNOWLEDGE_LINK_REFRESH_NAMESAKES} pages are named ${crowded.join(', ')}; links to the rest were left as they were`,
    );
  if (!sources.length) {
    if (crowded.length) throw crowdedError();
    return;
  }
  let done = 0;
  for (let start = 0; start < Math.min(sources.length, maxSources); start += MAX_KNOWLEDGE_LINK_REFRESH_SOURCES) {
    const batch = sources.slice(start, Math.min(start + MAX_KNOWLEDGE_LINK_REFRESH_SOURCES, maxSources));
    const toRead = batch.filter(id => !found.read.has(id));
    const live = new Map(
      toRead.length ? (await storage.getPages({ ids: toRead, read: 'all' })).map(page => [page.id, page]) : [],
    );
    for (const id of batch) {
      const page = found.read.get(id);
      if (page) live.set(id, page);
    }
    const resolver = new BodyLinkResolver(storage);
    for (const id of batch) {
      // The rest of this chunk keeps its links; the next chunk gets its own lookups.
      if (resolver.looked >= MAX_KNOWLEDGE_PAGE_BODY_LINKS) break;
      const source = live.get(id);
      // A source that is gone keeps no links.
      if (source) await syncKnowledgePageBodyLinks(storage, source, resolver);
      else await storage.replacePageBodyLinks({ pageId: id, links: [] });
      done++;
    }
  }
  const left = sources.length - done;
  if (left > 0) {
    const names = pages.map(page => `"${page.name}"`).join(', ');
    throw new KnowledgeLinkRefreshIncompleteError(
      `${left} more pages link to ${names}; their links were left as they were`,
    );
  }
  if (crowded.length) throw crowdedError();
}

/**
 * Runs a link-index update after a write that already landed. A store without the link index skips
 * it silently; any other failure is reported, not thrown, since the write itself succeeded.
 */
export async function updateKnowledgeLinks(
  warn: ((message: string) => void) | undefined,
  work: () => Promise<void>,
): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (error instanceof KnowledgeUnsupportedCapabilityError) return;
    warn?.(`Knowledge link index update failed; run knowledge.reindexLinks() to repair: ${String(error)}`);
  }
}

/** Rebuilds every page's body links from its body. Returns how many pages were indexed. */
export async function reindexKnowledgeLinks(storage: KnowledgeStorage): Promise<number> {
  let count = 0;
  // listPages leaves scope pages out, so walk the scope tree for their bodies.
  const scopeParents: Array<string | null> = [null];
  while (scopeParents.length) {
    const parentId = scopeParents.pop()!;
    let cursor: string | undefined;
    do {
      const { pages, nextCursor } = await storage.listChildScopes({ parentId, cursor, limit: LIST_PAGE });
      for (const scope of pages) {
        await syncKnowledgePageBodyLinks(storage, scope);
        count++;
        scopeParents.push(scope.id);
      }
      cursor = nextCursor;
    } while (cursor);
  }
  let cursor: string | undefined;
  do {
    const { pages, nextCursor } = await storage.listPages({ read: 'all', cursor, limit: LIST_PAGE });
    for (const page of pages) {
      await syncKnowledgePageBodyLinks(storage, page);
      count++;
    }
    cursor = nextCursor;
  } while (cursor);
  return count;
}

/** A body `[[ref]]` written by a tool, after {@link resolveKnowledgeBodyKeyRefs}. */
export interface KnowledgeWrittenBodyLinks {
  /** The body with each rewritten ref replaced by its full ref. */
  body: string;
  /** Bare keys rewritten to the one nearby page they name. */
  rewritten: Array<{ ref: string; to: string }>;
  /**
   * Refs that still name no page; `candidates` are the full refs of nearby pages with that key.
   * `incomplete` means the search stopped at its lookup budget before it looked everywhere near,
   * so a page with that key may still exist.
   */
  unresolved: Array<{ ref: string; candidates: string[]; incomplete?: true }>;
}

/**
 * The most page lookups (one path checked, or one page of children listed) a single write spends
 * looking for bare keys; past it the remaining refs come back `incomplete`.
 */
export const MAX_KNOWLEDGE_KEY_REF_LOOKUPS = 200;

/**
 * Turns body `[[key]]`s the link index can't resolve into the full ref of the one page they name
 * near the written page. Agents often link a page by its key (`[[observational-memory]]`) while
 * the index reads a bare ref as a name; such a link stays unresolved, or is ambiguous when other
 * scopes hold pages with that name. For each such ref, nearest ancestor first (`parentId` up to its
 * scope), this looks for readable pages keyed `ref` directly under the ancestor or one level
 * below it (paging through every child), and stops at the first ancestor with a match: one match is rewritten to its
 * `scope#key/key` ref, several leave the ref as written and come back as candidates. Only pages
 * `read` can see are considered, so a rewrite never reveals a page the writer can't read. The search
 * spends at most {@link MAX_KNOWLEDGE_KEY_REF_LOOKUPS} lookups; refs it could not finish come back
 * `incomplete`.
 */
export async function resolveKnowledgeBodyKeyRefs(
  storage: KnowledgeStorage,
  read: KnowledgeReadScope,
  input: {
    body: string;
    scopeId: string;
    parentId: string;
    span?: { start: number; end: number };
    /**
     * The page this write creates under `parentId` (no `id`) or edits (its `id`, and `was`, its name
     * before the write), as it will be once the write lands. A bare link to its own key is rewritten to
     * its full ref; links that will name it (its full ref, or a name the index will resolve once the
     * write lands) are left as written and not reported.
     */
    self?: { id?: string; key?: string; name: string; was?: string };
  },
): Promise<KnowledgeWrittenBodyLinks> {
  // Blank code with same-length spaces so match offsets still index the original body; code is read
  // over the whole body, so a fence opened before `span` still hides the links inside it.
  const prose = input.body
    .replace(FENCED_CODE, match => ' '.repeat(match.length))
    .replace(INLINE_CODE, match => ' '.repeat(match.length));
  const span = input.span ?? { start: 0, end: input.body.length };
  const links = [...prose.matchAll(WIKILINK)].filter(
    match => match.index! >= span.start && match.index! + match[0].length <= span.end && match[1]!.trim(),
  );
  const refs = [...new Set(links.map(match => match[1]!.trim()))].slice(0, MAX_KNOWLEDGE_PAGE_BODY_LINKS);
  if (!refs.length) return { body: input.body, rewritten: [], unresolved: [] };
  // A ref counts as resolved only when the writer and the link index (which reads every page) agree on
  // its page; otherwise the index would store no link, or one the writer can't see. The index's answer
  // only decides whether to search, so it never reaches the output.
  const [resolved, indexed] = await Promise.all([
    new BodyLinkResolver(storage, read).resolve(refs, input.scopeId),
    new BodyLinkResolver(storage).resolve(refs, input.scopeId),
  ]);
  let missing = refs.filter(ref => resolved.get(ref) === null || resolved.get(ref) !== indexed.get(ref));
  if (!missing.length) return { body: input.body, rewritten: [], unresolved: [] };

  let keys = missing.filter(ref => !/[/#%]/.test(ref));
  // Nearest first, ending at the scope page; an unkeyed ancestor has no path, so the walk stops there.
  const self = input.self;
  const chain = keys.length || self?.key ? await storage.getPageParents({ parentId: input.parentId, read }) : [];
  const scope = chain.at(-1);
  const parentPath = chain.slice(0, -1);
  const selfRewrites: KnowledgeWrittenBodyLinks['rewritten'] = [];
  if (self) {
    // Names match as the index reads them, case-insensitive; keys match exactly, as path lookups do.
    const own = new Set<string>();
    const ownExact = new Set<string>();
    const selfRef =
      self.key && scope?.isScope && scope.address && parentPath.every(page => page.key)
        ? `${scope.address}#${[...parentPath.map(page => page.key!).reverse(), self.key].join('/')}`
        : undefined;
    if (selfRef) ownExact.add(selfRef);
    // A ref the index reads as a name (no "#" past its start) resolves after the write as the store
    // will be: the page under its new name, not under its old one. It is left as written when that
    // leaves one page with the name in the scope, or none there and one anywhere.
    const names = new Set([self.name, self.was].filter(n => n !== undefined).map(knowledgeLinkRefKey));
    for (const ref of missing) {
      if (ref.indexOf('#') > 0 || !names.has(knowledgeLinkRefKey(ref))) continue;
      const isSelf = knowledgeLinkRefKey(ref) === knowledgeLinkRefKey(self.name) ? 1 : 0;
      const others = async (scopeId?: string) =>
        (await storage.findPagesByName({ name: ref, read, scopeId, limit: 3 })).filter(page => page.id !== self.id)
          .length;
      const inScope = (await others(input.scopeId)) + isSelf;
      if (inScope === 1 || (inScope === 0 && (await others()) === 1)) own.add(knowledgeLinkRefKey(ref));
    }
    // The page's own key, written bare, names the page itself: it sits nearer than any match the search finds.
    if (
      selfRef &&
      !/[\]`]/.test(selfRef) &&
      knowledgeLinkRefKey(selfRef).length <= MAX_KNOWLEDGE_PAGE_LINK_REF_LENGTH
    ) {
      for (const ref of keys) {
        if (ref === self.key && !own.has(knowledgeLinkRefKey(ref))) {
          selfRewrites.push({ ref, to: selfRef });
          ownExact.add(ref);
        }
      }
    }
    const isOwn = (ref: string) => ownExact.has(ref) || own.has(knowledgeLinkRefKey(ref));
    missing = missing.filter(ref => !isOwn(ref));
    keys = keys.filter(ref => !isOwn(ref));
    if (!missing.length && !selfRewrites.length) return { body: input.body, rewritten: [], unresolved: [] };
  }

  const matches = new Map<string, string[]>();
  const incomplete = new Set<string>();
  if (keys.length) {
    const ancestors: Array<{ page: KnowledgePage; path: string[] }> = [];
    if (scope?.isScope && scope.address) {
      for (let i = 0; i < chain.length; i++) {
        const above = chain.slice(i, -1);
        if (above.some(page => !page.key)) continue;
        ancestors.push({ page: chain[i]!, path: above.map(page => page.key!).reverse() });
      }
    }
    let pending = keys;
    let budget = MAX_KNOWLEDGE_KEY_REF_LOOKUPS;
    for (const { page, path } of ancestors) {
      if (!pending.length) break;
      const folders = [path];
      let cursor: string | undefined;
      let listed = false;
      // Each listing costs one lookup, and the folders found so far cost one per pending ref: stop
      // listing as soon as those lookups could no longer fit in what is left.
      while (budget >= 1 + pending.length * folders.length) {
        budget--;
        const { pages: children, nextCursor } = await storage.listChildPages({
          parentId: page.id,
          read,
          cursor,
          limit: MAX_KNOWLEDGE_PAGE_LIST_LIMIT,
        });
        for (const child of children) if (child.key) folders.push([...path, child.key]);
        if (!nextCursor) {
          listed = true;
          break;
        }
        cursor = nextCursor;
      }
      if (!listed || pending.length * folders.length > budget) {
        for (const ref of pending) incomplete.add(ref);
        break;
      }
      const lookups = pending.flatMap(ref => folders.map(folder => ({ ref, path: [...folder, ref] })));
      budget -= lookups.length;
      const found = storage.getPagesByPaths
        ? await storage.getPagesByPaths({ scopeId: scope!.id, paths: lookups.map(l => l.path), read })
        : await Promise.all(lookups.map(l => storage.getPageByPath({ scopeId: scope!.id, path: l.path, read })));
      const hits = new Map<string, Set<string>>();
      lookups.forEach((lookup, i) => {
        const hit = found[i];
        if (!hit || hit.deletedAt) return;
        if (!hits.has(lookup.ref)) hits.set(lookup.ref, new Set());
        hits.get(lookup.ref)!.add(`${scope!.address}#${lookup.path.join('/')}`);
      });
      for (const [ref, full] of hits) matches.set(ref, [...full]);
      pending = pending.filter(ref => !hits.has(ref));
    }
  }

  const rewritten: KnowledgeWrittenBodyLinks['rewritten'] = [...selfRewrites];
  const unresolved: KnowledgeWrittenBodyLinks['unresolved'] = [];
  for (const ref of missing) {
    const candidates = matches.get(ref) ?? [];
    // A key holding "]" would end the rewritten [[link]] early, a backtick can pair with another into code
    // the index skips, and the index drops a ref longer than it keeps, so such a match is only listed.
    const to = candidates.length === 1 ? candidates[0]! : undefined;
    if (to && !/[\]`]/.test(to) && knowledgeLinkRefKey(to).length <= MAX_KNOWLEDGE_PAGE_LINK_REF_LENGTH) {
      rewritten.push({ ref, to });
    } else unresolved.push({ ref, candidates, ...(incomplete.has(ref) ? { incomplete: true as const } : {}) });
  }
  if (!rewritten.length) return { body: input.body, rewritten, unresolved };

  const target = new Map(rewritten.map(({ ref, to }) => [ref, to]));
  let body = '';
  let at = 0;
  for (const match of links) {
    const to = target.get(match[1]!.trim());
    if (!to) continue;
    body += `${input.body.slice(at, match.index)}[[${to}]]`;
    at = match.index! + match[0].length;
  }
  return { body: body + input.body.slice(at), rewritten, unresolved };
}

/**
 * A batched link repair that would stop at a cap the op-by-op refreshes enforce one write at a time
 * (namesakes, subtree size): the caller saves op by op instead, so the caps apply exactly as they do
 * there.
 */
export class KnowledgeLinkRepairUnsupportedError extends Error {
  constructor(readonly reason: string) {
    super(`batched link repair: ${reason}`);
    this.name = 'KnowledgeLinkRepairUnsupportedError';
  }
}

/** True when the store has every set-based read and write {@link repairKnowledgeLinks} uses. */
export function canRepairKnowledgeLinksInBatch(storage: KnowledgeStorage): boolean {
  return !!(
    storage.getPageChains &&
    storage.getPagesByPaths &&
    storage.getPageSubtrees &&
    storage.findPagesByNames &&
    storage.applyPageWrites
  );
}

export interface KnowledgeLinkRepair {
  /** Pages whose body links are rewritten from their body ({@link syncKnowledgePageBodyLinks}); the last given per id counts. */
  synced: KnowledgePage[];
  /** Pages links to which are re-resolved ({@link refreshKnowledgeLinksTo}), as given then. */
  refreshed: Array<{ page: KnowledgePage; withDescendants: boolean }>;
}

/**
 * Every {@link syncKnowledgePageBodyLinks} and {@link refreshKnowledgeLinksTo} of a flush, run once
 * over the store as the flush left it, a few statements per chunk of up to
 * {@link MAX_KNOWLEDGE_LINK_REFRESH_SOURCES} pages: each page's links come out as they do when the
 * calls run one after another after the writes. Linking pages past `limit` (default
 * {@link MAX_KNOWLEDGE_LINK_REPAIR_SOURCES}), in page id order, keep their links and come back in
 * `deferred`; the synced pages are always written. Throws {@link KnowledgeLinkRepairUnsupportedError},
 * having written nothing, when a namesake or subtree cap could bite.
 */
export async function repairKnowledgeLinks(
  storage: KnowledgeStorage,
  repair: KnowledgeLinkRepair,
  options: { limit?: number } = {},
): Promise<{ rewritten: number; deferred: string[] }> {
  const synced = new Map(repair.synced.map(page => [page.id, page]));
  if (!synced.size && !repair.refreshed.length) return { rewritten: 0, deferred: [] };

  // What each refreshed page (and, with descendants, its subtree) answers to now.
  const roots = repair.refreshed.filter(item => item.withDescendants).map(item => item.page.id);
  const subtrees = roots.length
    ? await storage.getPageSubtrees!({ rootIds: [...new Set(roots)], limit: MAX_KNOWLEDGE_MOVE_PAGES })
    : {};
  const affected: KnowledgePage[] = [];
  for (const { page, withDescendants } of repair.refreshed) {
    affected.push(page);
    if (!withDescendants) continue;
    const under = subtrees[page.id];
    if (!under) throw new KnowledgeLinkRepairUnsupportedError('a moved subtree past the move limit');
    affected.push(...under);
  }
  const parentIds = affected.flatMap(page => (!page.isScope && page.key && page.parentId ? [page.parentId] : []));
  const chains = parentIds.length ? await storage.getPageChains!({ ids: [...new Set(parentIds)], read: 'all' }) : {};
  const refs = new Set<string>();
  const names = new Set<string>();
  for (const page of affected) {
    const parents = !page.isScope && page.key && page.parentId ? (chains[page.parentId] ?? []) : [];
    for (const key of refKeysOf(page, parents)) refs.add(key);
    if (!page.deletedAt) names.add(page.name);
  }
  const namesakes = new Set<string>();
  if (names.size) {
    const byName = await storage.findPagesByNames!({
      names: [...names],
      read: 'all',
      limit: MAX_KNOWLEDGE_LINK_REFRESH_NAMESAKES + 1,
    });
    for (const found of Object.values(byName)) {
      if (found.length > MAX_KNOWLEDGE_LINK_REFRESH_NAMESAKES) {
        throw new KnowledgeLinkRepairUnsupportedError('a name past the namesake limit');
      }
      for (const namesake of found) namesakes.add(namesake.id);
    }
  }
  const limit = options.limit ?? MAX_KNOWLEDGE_LINK_REPAIR_SOURCES;
  const found = affected.length
    ? await linkSources(storage, { refs, affected, names, namesakes }, Math.max(0, limit))
    : { ids: [], read: new Map<string, KnowledgePage>() };
  // Synced pages are written from the row the flush left, as the sync would; the linking pages
  // up to the limit are re-read (unless finding them read them). A source that is gone keeps no links.
  const unread = found.ids.filter(id => !synced.has(id)).sort();
  const now = unread.slice(0, Math.max(0, limit));
  const deferred = unread.slice(now.length);
  const toRead = now.filter(id => !found.read.has(id));
  const live = new Map<string, KnowledgePage>();
  for (let i = 0; i < toRead.length; i += MAX_KNOWLEDGE_LINK_REFRESH_SOURCES) {
    for (const page of await storage.getPages({
      ids: toRead.slice(i, i + MAX_KNOWLEDGE_LINK_REFRESH_SOURCES),
      read: 'all',
    })) {
      live.set(page.id, page);
    }
  }
  for (const id of now) {
    const page = found.read.get(id);
    if (page && !page.deletedAt) live.set(id, page);
  }
  const rewrite = new Map<string, KnowledgePage | null>();
  for (const [id, page] of synced) rewrite.set(id, page);
  for (const id of now) rewrite.set(id, live.get(id) ?? null);

  // Chunks of up to MAX_KNOWLEDGE_LINK_REFRESH_SOURCES pages and MAX_KNOWLEDGE_PAGE_BODY_LINKS
  // lookups (a page never has more), each resolved and written in a few statements.
  type Entries = Array<[string, { ref: string; count: number }]>;
  const chunks: Array<Array<[string, Entries]>> = [[]];
  let looked = 0;
  for (const [id, page] of rewrite) {
    const byKey = new Map<string, { ref: string; count: number }>();
    if (page && !page.deletedAt) {
      for (const [ref, count] of knowledgeBodyLinkRefs(page.body)) {
        const key = knowledgeLinkRefKey(ref);
        if (key.length > MAX_KNOWLEDGE_PAGE_LINK_REF_LENGTH) continue;
        const entry = byKey.get(key);
        if (entry) entry.count += count;
        else byKey.set(key, { ref, count });
      }
    }
    const entries = [...byKey];
    let chunk = chunks.at(-1)!;
    if (
      chunk.length &&
      (chunk.length >= MAX_KNOWLEDGE_LINK_REFRESH_SOURCES || looked + entries.length > MAX_KNOWLEDGE_PAGE_BODY_LINKS)
    ) {
      chunks.push((chunk = []));
      looked = 0;
    }
    chunk.push([id, entries]);
    looked += entries.length;
  }
  for (const chunk of chunks) {
    if (!chunk.length) continue;
    const lookups: Array<{ ref: string; home: string }> = [];
    for (const [id, entries] of chunk) {
      const page = rewrite.get(id);
      if (page) for (const [, { ref }] of entries) lookups.push({ ref, home: page.scopeId });
    }
    const resolved = await resolveKnowledgeBodyLinks(storage, lookups);
    await storage.applyPageWrites!({
      writes: chunk.map(([pageId, entries]) => {
        const home = rewrite.get(pageId)?.scopeId;
        return {
          op: 'replace-links' as const,
          pageId,
          links: entries.map(([key, { ref, count }]) => ({
            ref: key,
            toPageId: home === undefined ? null : (resolved.get(`${home}\u0000${ref}`) ?? null),
            count,
          })),
        };
      }),
    });
  }
  return { rewritten: now.length, deferred };
}

/** What {@link BodyLinkResolver} answers for each `(home, ref)`, keyed `home\0ref`, in a fixed number of reads. */
async function resolveKnowledgeBodyLinks(
  storage: KnowledgeStorage,
  lookups: Array<{ ref: string; home: string }>,
): Promise<Map<string, string | null>> {
  const answers = new Map<string, string | null>();
  if (!lookups.length) return answers;
  const keyOf = (home: string, ref: string) => `${home}\u0000${ref}`;
  const byId = new Set(
    (await storage.getPages({ ids: [...new Set(lookups.map(item => item.ref))], read: 'all' })).map(page => page.id),
  );
  const remaining = lookups.filter(({ ref, home }) => {
    if (!byId.has(ref)) return true;
    answers.set(keyOf(home, ref), ref);
    return false;
  });
  const paths = new Map<string, ReturnType<typeof parseKnowledgePageRef>>();
  const addresses = new Set<string>();
  for (const { ref } of remaining) {
    if (ref.indexOf('#') > 0) {
      const parsed = parseKnowledgePageRef(ref);
      paths.set(ref, parsed);
      if (parsed) addresses.add(parsed.scope);
    } else {
      addresses.add(ref);
    }
  }
  const scopes = new Map<string, string>();
  if (addresses.size) {
    for (const scope of await storage.getScopesByAddress([...addresses])) {
      if (!scope.deletedAt && scope.address) scopes.set(scope.address, scope.id);
    }
  }
  // Paths, one read per scope they name.
  const pathsByScope = new Map<string, Map<string, string[]>>();
  for (const [ref, parsed] of paths) {
    const scopeId = parsed && scopes.get(parsed.scope);
    if (!scopeId) continue;
    if (!pathsByScope.has(scopeId)) pathsByScope.set(scopeId, new Map());
    pathsByScope.get(scopeId)!.set(ref, parsed.path);
  }
  const pathAnswers = new Map<string, string | null>();
  for (const [scopeId, refs] of pathsByScope) {
    const found = await storage.getPagesByPaths!({ scopeId, paths: [...refs.values()], read: 'all' });
    [...refs.keys()].forEach((ref, i) => pathAnswers.set(ref, found[i]?.id ?? null));
  }
  // Names: in the home scope first (one read per home scope), then anywhere (one read).
  const namesByHome = new Map<string, Set<string>>();
  for (const { ref, home } of remaining) {
    if (paths.has(ref)) {
      answers.set(keyOf(home, ref), pathAnswers.get(ref) ?? null);
      continue;
    }
    const scopeId = scopes.get(ref);
    if (scopeId) {
      answers.set(keyOf(home, ref), scopeId);
      continue;
    }
    if (!namesByHome.has(home)) namesByHome.set(home, new Set());
    namesByHome.get(home)!.add(ref);
  }
  const anywhere = new Map<string, string[]>();
  for (const [home, names] of namesByHome) {
    const found = await storage.findPagesByNames!({ names: [...names], read: 'all', scopeId: home, limit: 2 });
    for (const name of names) {
      const inHome = found[name] ?? [];
      if (inHome.length) answers.set(keyOf(home, name), inHome.length === 1 ? inHome[0]!.id : null);
      else anywhere.set(name, [...(anywhere.get(name) ?? []), home]);
    }
  }
  if (anywhere.size) {
    const found = await storage.findPagesByNames!({ names: [...anywhere.keys()], read: 'all', limit: 2 });
    for (const [name, homes] of anywhere) {
      const pages = found[name] ?? [];
      for (const home of homes) answers.set(keyOf(home, name), pages.length === 1 ? pages[0]!.id : null);
    }
  }
  return answers;
}
