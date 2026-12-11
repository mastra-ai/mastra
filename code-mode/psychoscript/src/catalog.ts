// No @mastra/core imports here: the worker bundle includes this file (see `describe.ts`).

/** What a program can find out about a tool without describing it. */
export interface CatalogItem {
  name: string;
  description: string;
}

/** A tool the program can call, under the name the model calls it. */
export interface CatalogEntry extends CatalogItem {
  tool: unknown;
}

export interface ToolDescription {
  name: string;
  description: string;
  /** How to call it, with TypeScript-like input and output types. */
  signature: string;
  input: string;
  output: string;
}

/** The tools a restored run may call: the ones it started with, kept in its metadata. */
export function narrowCatalog<T extends CatalogItem>(entries: T[], metadata: unknown): T[] {
  const saved = metadata as { v?: unknown; tools?: unknown } | null | undefined;
  if (saved?.v !== 1 || !Array.isArray(saved.tools)) return entries;
  const allowed = new Set(saved.tools);
  return entries.filter(entry => allowed.has(entry.name));
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** How the program calls a tool: `tools.name` for identifiers, `tools["name"]` otherwise. */
export function toolPath(name: string): string {
  return IDENTIFIER.test(name) ? `tools.${name}` : `tools[${JSON.stringify(name)}]`;
}

const TOKEN_SPLIT = /[\s\-_.,;:!?()[\]{}'"/\\]+/;

function tokenize(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .split(TOKEN_SPLIT)
        .filter(token => token.length >= 2),
    ),
  ];
}

export interface SearchResult {
  name: string;
  description: string;
}

/**
 * Keyword search over tool names and descriptions. Name matches weigh more than description matches,
 * and a query naming a tool exactly ranks it first.
 */
export function searchCatalog(entries: CatalogItem[], query: string, limit: number): SearchResult[] {
  const normalized = query.trim().toLowerCase();
  const tokens = tokenize(normalized);
  const scored = entries.map(entry => {
    const name = entry.name.toLowerCase();
    const nameTokens = new Set(tokenize(entry.name));
    const descriptionTokens = new Set(tokenize(entry.description));
    let score = name === normalized ? 10 : 0;
    for (const token of tokens) {
      if (nameTokens.has(token)) score += 3;
      else if (name.includes(token)) score += 2;
      if (descriptionTokens.has(token)) score += 1;
    }
    return { entry, score };
  });
  return scored
    .filter(item => normalized === '' || item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ entry }) => ({
      name: entry.name,
      description: entry.description.length > 200 ? `${entry.description.slice(0, 197)}...` : entry.description,
    }));
}

/** Up to three tool names close to a name that does not exist. */
export function suggestNames(entries: CatalogItem[], name: string): string[] {
  const lower = name.toLowerCase();
  const close = entries
    .map(entry => entry.name)
    .filter(candidate => {
      const other = candidate.toLowerCase();
      return other.includes(lower) || lower.includes(other);
    });
  if (close.length > 0) return close.slice(0, 3);
  return searchCatalog(entries, name, 3).map(result => result.name);
}
