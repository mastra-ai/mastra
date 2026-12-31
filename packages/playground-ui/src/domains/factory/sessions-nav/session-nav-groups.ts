import { SESSION_ROW_WINDOW } from './session-nav-item';
import type { SessionGroup, SessionGroupHeading, SessionNavItem } from './session-nav-item';

/** Pinned sessions first, then the most recently updated. */
export function sortSessionItems<Item extends Pick<SessionNavItem, 'pinned' | 'updatedAt'>>(
  items: readonly Item[],
): Item[] {
  return items.toSorted(
    (a, b) => Number(b.pinned) - Number(a.pinned) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
  );
}

/**
 * Sorts items into the given headings, in heading order; empty groups are dropped and items
 * whose key matches no heading are not shown. Each group shows its window plus any extra rows.
 */
export function groupSessionItems<Item extends SessionNavItem>({
  items,
  headings,
  groupKeyOf,
  openId,
  extraRows = {},
}: {
  items: readonly Item[];
  headings: readonly SessionGroupHeading[];
  groupKeyOf: (item: Item) => string;
  openId?: string;
  extraRows?: Readonly<Record<string, number>>;
}): SessionGroup<Item>[] {
  const sorted = sortSessionItems(items);
  return headings.flatMap(heading => {
    const members = sorted.filter(item => groupKeyOf(item) === heading.key);
    if (members.length === 0) return [];
    const openIndex = openId === undefined ? -1 : members.findIndex(item => item.id === openId);
    const window = SESSION_ROW_WINDOW + (extraRows[heading.key] ?? 0);
    const rows = members.slice(0, window);
    // The open session stays in view even when it sits below the fold.
    const open = openIndex >= window ? members[openIndex] : undefined;
    return [
      {
        ...heading,
        total: members.length,
        ...(openIndex === -1 ? {} : { openIndex }),
        rows: open ? [...rows, open] : rows,
      },
    ];
  });
}
