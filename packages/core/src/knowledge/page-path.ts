import type { KnowledgeStorage } from '../storage/domains/knowledge/base';
import { MAX_KNOWLEDGE_PAGE_DEPTH, MAX_KNOWLEDGE_PAGE_SEGMENT_LENGTH } from '../storage/domains/knowledge/pages';
import type { KnowledgePage, KnowledgeReadScope } from '../storage/domains/knowledge/pages';

/**
 * Why a new page key can't be used: a `|` in it would read as the start of a label in a `[[ref]]`
 * path. Pages saved with one before keep it. A page name may hold `|`; a link escapes it as `\|`.
 * Undefined when the key can be used.
 */
export function knowledgePageKeySeparatorProblem(key: string): string | undefined {
  if (!key.includes('|')) return undefined;
  return `Knowledge page key "${key}" must not contain "|"; a [[link]] reads the text after "|" as its label.`;
}

/**
 * A reversible page key for a source ID: `/`, `#`, `%`, `:` and `~` become `~` and two hex digits,
 * and an empty ID is `~`. As Platform's sink, so imported paths match.
 */
export function knowledgeImportKey(sourceId: string): string {
  if (!sourceId) return '~';
  return sourceId.replace(/[/#%:~]/g, char => `~${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Why a path of page titles can't be placed under a page `targetDepth` keys below its scope: no
 * segments, an empty or blank segment, a segment whose key ({@link knowledgeImportKey}) is too long to
 * link to, or more levels than a page may sit below its scope. Null when it can. Shared by the
 * importer sink and the `knowledge_page` tool, so both refuse the same paths.
 */
export function knowledgePagePathProblem(
  path: string[],
  targetDepth: number,
  limit: number = MAX_KNOWLEDGE_PAGE_DEPTH,
): string | null {
  if (path.length === 0) return 'path must have at least one segment';
  if (path.some(segment => !segment.trim())) return 'path segments must not be empty or blank';
  if (path.some(segment => segment.includes('\n'))) return 'path segments must not contain a newline';
  // The encoded key, which can be three times the segment.
  if (path.some(segment => knowledgeImportKey(segment).length > MAX_KNOWLEDGE_PAGE_SEGMENT_LENGTH)) {
    return `path segment keys must be at most ${MAX_KNOWLEDGE_PAGE_SEGMENT_LENGTH} characters`;
  }
  if (targetDepth + path.length > limit) {
    return `path would sit more than ${limit} levels below the scope`;
  }
  return null;
}

/**
 * Walks `segments` down from `from`, one page per segment keyed {@link knowledgeImportKey} of it, and
 * returns the last. A page already at a segment's key path (looked up through `read`) is locked and
 * read again; it is used when it still sits there, live, under the page before it, and `changed`
 * is thrown when it no longer does. A missing one is made by `create`, which names it and keeps any
 * bookkeeping of its own. Shared by the importer sink's path folders and the `knowledge_page` tool,
 * so both walk a path the same way.
 */
export async function ensureKnowledgePagePath(
  storage: KnowledgeStorage,
  input: {
    scopeId: string;
    from: { page: KnowledgePage; keys: string[] };
    segments: string[];
    read: KnowledgeReadScope;
    changed: (segments: string[]) => Error;
    found?: (page: KnowledgePage) => void;
    create: (parent: KnowledgePage, key: string, segment: string, keys: string[]) => Promise<KnowledgePage>;
  },
): Promise<{ page: KnowledgePage; keys: string[] }> {
  let at = input.from;
  for (const [i, segment] of input.segments.entries()) {
    const key = knowledgeImportKey(segment);
    const keys = [...at.keys, key];
    const found = await storage.getPageByPath({ scopeId: input.scopeId, path: keys, read: input.read });
    if (found) {
      await storage.lockPages([found.id]);
      const fresh = await storage.getPage({ id: found.id, read: input.read });
      if (!fresh || fresh.deletedAt || fresh.mergedInto || fresh.parentId !== at.page.id || fresh.key !== key) {
        throw input.changed(input.segments.slice(0, i + 1));
      }
      input.found?.(fresh);
      at = { page: fresh, keys };
      continue;
    }
    at = { page: await input.create(at.page, key, segment, keys), keys };
  }
  return at;
}
