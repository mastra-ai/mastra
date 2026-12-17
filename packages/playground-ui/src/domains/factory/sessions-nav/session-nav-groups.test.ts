// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { createPinnedSessionsStore } from './pinned-sessions-store';
import { groupSessionItems, sortSessionItems } from './session-nav-groups';
import { SESSION_ROW_WINDOW } from './session-nav-item';
import type { SessionNavItem } from './session-nav-item';

function item(id: string, minute: number, extra: Partial<SessionNavItem> = {}): SessionNavItem {
  return {
    id,
    name: id,
    url: `/s/${id}`,
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
    pinned: false,
    ...extra,
  };
}

const headings = [
  { key: 'a', label: 'Agent A', icon: 'agent' as const },
  { key: 'b', label: 'Agent B', icon: 'agent' as const },
  { key: 'c', label: 'Agent C', icon: 'agent' as const },
];

describe('sortSessionItems', () => {
  it('puts pinned sessions first, then the newest', () => {
    const sorted = sortSessionItems([item('old', 1), item('new', 3), item('pinned', 0, { pinned: true })]);
    expect(sorted.map(row => row.id)).toEqual(['pinned', 'new', 'old']);
  });
});

describe('groupSessionItems', () => {
  it('follows heading order and drops empty groups', () => {
    const items = [item('b1', 1), item('a1', 2), item('a2', 3)];
    const groups = groupSessionItems({ items, headings, groupKeyOf: row => row.id.charAt(0) });
    expect(groups.map(group => [group.key, group.rows.map(row => row.id)])).toEqual([
      ['a', ['a2', 'a1']],
      ['b', ['b1']],
    ]);
  });

  it('windows each group and shows more on request', () => {
    const items = Array.from({ length: SESSION_ROW_WINDOW + 5 }, (_, index) => item(`a${index}`, index));
    const [folded] = groupSessionItems({ items, headings, groupKeyOf: () => 'a' });
    expect(folded).toMatchObject({ total: SESSION_ROW_WINDOW + 5 });
    expect(folded?.rows).toHaveLength(SESSION_ROW_WINDOW);
    const [deepened] = groupSessionItems({ items, headings, groupKeyOf: () => 'a', extraRows: { a: 20 } });
    expect(deepened?.rows).toHaveLength(SESSION_ROW_WINDOW + 5);
  });

  it('keeps the open session in view below the fold', () => {
    const items = Array.from({ length: SESSION_ROW_WINDOW + 3 }, (_, index) => item(`a${index}`, 100 - index));
    const [group] = groupSessionItems({ items, headings, groupKeyOf: () => 'a', openId: `a${SESSION_ROW_WINDOW + 2}` });
    expect(group?.openIndex).toBe(SESSION_ROW_WINDOW + 2);
    expect(group?.rows.at(-1)?.id).toBe(`a${SESSION_ROW_WINDOW + 2}`);
    expect(group?.rows).toHaveLength(SESSION_ROW_WINDOW + 1);
  });
});

describe('createPinnedSessionsStore', () => {
  it('stores pins under the host key', () => {
    const store = createPinnedSessionsStore('test.pinnedSessions');
    store.setPinned('s1', true);
    store.setPinned('s2', true);
    store.setPinned('s1', false);
    expect([...store.read()]).toEqual(['s2']);
    expect(JSON.parse(localStorage.getItem('test.pinnedSessions') ?? 'null')).toEqual(['s2']);
  });
});
