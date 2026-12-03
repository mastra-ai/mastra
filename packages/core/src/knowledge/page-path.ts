import { MAX_KNOWLEDGE_PAGE_DEPTH, MAX_KNOWLEDGE_PAGE_LINK_REF_LENGTH } from '../storage/domains/knowledge/pages';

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
export function knowledgePagePathProblem(path: string[], targetDepth: number): string | null {
  if (path.length === 0) return 'path must have at least one segment';
  if (path.some(segment => !segment.trim())) return 'path segments must not be empty or blank';
  if (path.some(segment => segment.includes('\n'))) return 'path segments must not contain a newline';
  // The encoded key, which can be three times the segment.
  if (path.some(segment => knowledgeImportKey(segment).length > MAX_KNOWLEDGE_PAGE_LINK_REF_LENGTH)) {
    return `path segment keys must be at most ${MAX_KNOWLEDGE_PAGE_LINK_REF_LENGTH} characters`;
  }
  if (targetDepth + path.length > MAX_KNOWLEDGE_PAGE_DEPTH) {
    return `path would sit more than ${MAX_KNOWLEDGE_PAGE_DEPTH} levels below the scope`;
  }
  return null;
}
