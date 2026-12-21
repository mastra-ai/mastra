import { isRecord } from '../../messages/signal-data';
import type { BodyExtent } from './knowledge-body-range';

/** The tools `Knowledge.createTools()` gives an agent. */
export const KNOWLEDGE_TOOLS = new Set([
  'knowledge_search',
  'knowledge_read',
  'knowledge_page',
  'knowledge_note',
  'knowledge_pin',
  'knowledge_list',
]);

export interface PageSummary {
  id: string;
  name: string;
  address?: string;
  scope?: string;
  /** The full readable ref (`docs:mastra#observability/logging`); older cores send only the last `key`. */
  ref?: string;
  key?: string;
  description?: string;
  version?: number;
  body?: string;
}

export interface NoteSummary {
  id: string;
  text: string;
  author?: string;
  page?: PageSummary;
  /** Which `[[ref]]` in `text` links to which page id; refs the server couldn't resolve aren't here. */
  mentions?: Record<string, string>;
}

export const str = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

export function asPage(value: unknown): PageSummary | undefined {
  if (!isRecord(value) || !str(value.id) || typeof value.name !== 'string') return undefined;
  return value as unknown as PageSummary;
}

export function asNotes(value: unknown): NoteSummary[] {
  return Array.isArray(value)
    ? value.filter((note): note is NoteSummary => isRecord(note) && typeof note.text === 'string')
    : [];
}

/** The collapsed row's detail: the page name, then which part of it was read or written. */
export const withExtent = (name: string, extent: BodyExtent | undefined) =>
  extent?.row ? `${name}: ${extent.row}` : name;

/** Which page id each `[[ref]]` a card shows answers to, as far as this tool result says. */
export type RefIds = ReadonlyMap<string, string>;

/**
 * The refs a tool result resolves: the page's own id and ref, and every ref a note in the result
 * mentions (the server resolved those to page ids). A page body's links usually reappear in a note's
 * mentions; any that don't stay plain, since a chat has no page store to look them up in.
 */
export function resultRefIds(page: PageSummary | undefined, notes: NoteSummary[]): RefIds {
  const ids = new Map<string, string>();
  if (page) {
    ids.set(page.id, page.id);
    if (page.ref) ids.set(page.ref, page.id);
  }
  for (const note of notes) {
    if (!isRecord(note.mentions)) continue;
    for (const [ref, id] of Object.entries(note.mentions)) {
      if (typeof id === 'string' && id) ids.set(ref, id);
    }
  }
  return ids;
}

/** One entry of a `knowledge_list` result: a page or scope at some depth below the starting point. */
export interface ListEntry {
  ref: string;
  name: string;
  description?: string;
  depth: number;
  children: number;
  scope?: boolean;
}

export function asListEntry(value: unknown): ListEntry | undefined {
  if (!isRecord(value) || !str(value.ref) || typeof value.name !== 'string') return undefined;
  if (typeof value.depth !== 'number' || typeof value.children !== 'number') return undefined;
  return value as unknown as ListEntry;
}
