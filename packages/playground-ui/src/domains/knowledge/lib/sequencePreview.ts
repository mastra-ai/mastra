import type { KnowledgeExplorerSequenceItem } from '../components/KnowledgePageExplorer';
import type { KnowledgePagePayload } from '../pageTypes';
import type { KnowledgePageTreeRow } from './pageTree';

/** Rows of a sequence the tree and the graph card show before "N more · Open list". */
export const SEQUENCE_PREVIEW_LIMIT = 5;

/** The first rows of an opened sequence, in its own order, as the sequence route returns them. */
export interface SequencePreview {
  orderBy: 'timeline' | 'position';
  items: KnowledgeExplorerSequenceItem[];
  /** Live items in the whole sequence, child-page and nested items included. */
  itemCount: number;
}

/** One line of the page tree: a page, an item of an opened sequence, or that sequence's "N more · Open list". */
export type SequenceTreeEntry =
  /** `slot`: a child page's place in an opened position sequence's preview. */
  | { kind: 'page'; row: KnowledgePageTreeRow; slot?: number }
  | {
      kind: 'item';
      sequence: KnowledgePagePayload;
      item: KnowledgeExplorerSequenceItem;
      orderBy: SequencePreview['orderBy'];
      depth: number;
      /** 1-based place in the preview; position sequences show it. */
      slot: number;
    }
  | { kind: 'more'; sequence: KnowledgePagePayload; depth: number; count: number };

/**
 * Lays an opened sequence's first rows in among the tree's rows. Under each expanded sequence with a
 * preview: its preview rows in order, a child page standing in its own slot as its normal page row (its
 * subtree following), then "N more" where N counts every list row not shown (child-page items included,
 * even those that also render below), then the child pages the preview did not show. No page renders twice.
 */
export function composeSequenceRows(
  rows: readonly KnowledgePageTreeRow[],
  previews: ReadonlyMap<string, SequencePreview>,
): SequenceTreeEntry[] {
  const out: SequenceTreeEntry[] = [];
  const depthAt = (at: number) => rows[at]?.depth ?? -1;
  let index = 0;
  const walk = (end: number) => {
    while (index < end) {
      const row = rows[index];
      if (!row) return;
      index++;
      out.push({ kind: 'page', row });
      const preview = row.expanded ? previews.get(row.page.id) : undefined;
      // The subtree is every following row deeper than this one.
      let subtreeEnd = index;
      while (depthAt(subtreeEnd) > row.depth) subtreeEnd++;
      if (!preview) {
        walk(subtreeEnd);
        continue;
      }
      // Split the subtree into one group per direct child: the child's row and its own rows below it.
      const groups = new Map<string, [number, number]>();
      const order: string[] = [];
      for (let at = index; at < subtreeEnd;) {
        let groupEnd = at + 1;
        while (groupEnd < subtreeEnd && depthAt(groupEnd) > row.depth + 1) groupEnd++;
        const id = rows[at]?.page.id ?? '';
        groups.set(id, [at, groupEnd]);
        order.push(id);
        at = groupEnd;
      }
      const emitGroup = (id: string, slot?: number) => {
        const group = groups.get(id);
        if (!group) return;
        groups.delete(id);
        index = group[0];
        const first = out.length;
        walk(group[1]);
        const head = out[first];
        if (slot !== undefined && head?.kind === 'page') out[first] = { ...head, slot };
      };
      const shown = preview.items.slice(0, SEQUENCE_PREVIEW_LIMIT);
      shown.forEach((item, at) => {
        // A position sequence numbers its rows, page rows included; a timeline shows pages unnumbered.
        if (item.pageId && groups.has(item.pageId))
          emitGroup(item.pageId, preview.orderBy === 'position' ? at + 1 : undefined);
        else
          out.push({
            kind: 'item',
            sequence: row.page,
            item,
            orderBy: preview.orderBy,
            depth: row.depth + 1,
            slot: at + 1,
          });
      });
      const count = preview.itemCount - shown.length;
      if (count > 0) out.push({ kind: 'more', sequence: row.page, depth: row.depth + 1, count });
      for (const id of order) if (groups.has(id)) emitGroup(id);
      index = subtreeEnd;
    }
  };
  walk(rows.length);
  return out;
}

/** What an item's row says: its title, else its body's first line, else its type. */
export function sequenceItemText(item: KnowledgeExplorerSequenceItem): string {
  const title = item.title?.trim();
  if (title) return title;
  const line = item.body
    ?.split('\n')
    .map(part => part.trim())
    .find(Boolean);
  return line ?? item.type ?? 'Untitled item';
}
