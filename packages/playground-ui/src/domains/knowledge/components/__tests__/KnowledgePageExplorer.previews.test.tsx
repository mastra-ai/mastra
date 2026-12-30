// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useCallback, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '../../../../test/render';
import type { KnowledgePagePayload } from '../../pageTypes';
import type {
  KnowledgeExplorerQueryState,
  KnowledgeExplorerSequence,
  KnowledgeExplorerSequenceItem,
  KnowledgeExplorerSource,
} from '../KnowledgePageExplorer';
import { KnowledgePageExplorer } from '../KnowledgePageExplorer';

window.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const page = (
  id: string,
  parentId: string | null,
  name: string,
  extra: Partial<KnowledgePagePayload> = {},
): KnowledgePagePayload => ({
  id,
  scopeId: parentId === null ? id : 'org',
  parentId,
  isScope: parentId === null,
  position: 'a0',
  name,
  version: 1,
  createdBy: { author: 'host' },
  updatedBy: { author: 'host' },
  createdAt: '2026-10-28T00:00:00.000Z',
  updatedAt: '2026-10-28T00:00:00.000Z',
  ...extra,
});

const graph = {
  pages: [
    page('org', null, 'Acme'),
    page('log', 'org', 'Deploy log', { childCount: 0, sequence: { orderBy: 'timeline', itemCount: 3 } }),
  ],
  edges: [],
  pinnedIds: [],
  truncated: false,
};

const items: KnowledgeExplorerSequenceItem[] = ['Deploy 1.84', 'Deploy 1.83'].map((title, index) => ({
  id: `item-${index}`,
  sequenceId: 'log',
  externalId: `item-${index}`,
  occurredAt: `2026-11-0${2 - index}T12:00:00.000Z`,
  position: null,
  writtenAt: '2026-11-01T00:00:00.000Z',
  editedAt: null,
  deletedAt: null,
  type: null,
  title,
  body: null,
  links: [],
  properties: null,
  pageId: null,
  version: 1,
  writtenBy: 'importer:slack',
}));

// No data hook for previews: the host reads them and hands the explorer their states.
const source: KnowledgeExplorerSource = {
  usePage: () => ({ isPending: true, isError: false, error: null }),
  useSearch: () => ({ data: { results: [] } }),
};

function Host({ onIds }: { onIds: (ids: string[]) => void }) {
  const [ids, setIds] = useState<string[]>([]);
  const onIdsChange = useCallback(
    (next: string[]) => {
      onIds(next);
      setIds(next);
    },
    [onIds],
  );
  const states = new Map<string, KnowledgeExplorerQueryState<KnowledgeExplorerSequence>>(
    ids.map(id => [id, { data: { items, nextCursor: 'older' }, isPending: false, isError: false, error: null }]),
  );
  return (
    <KnowledgePageExplorer
      graph={graph}
      source={source}
      selectedPageId={null}
      onSelect={() => {}}
      view="tree"
      onViewChange={() => {}}
      sequencePreviews={{ states, onIdsChange }}
    />
  );
}

describe('KnowledgePageExplorer sequence previews from the host', () => {
  describe('when the person opens a sequence in the tree', () => {
    it('asks the host for that sequence and lists the items the host passes back', async () => {
      const onIds = vi.fn<(ids: string[]) => void>();
      renderWithProviders(<Host onIds={onIds} />);
      const tree = within(screen.getByRole('tree', { name: 'Knowledge pages' }));
      const expand = tree.queryByRole('button', { name: 'Expand Acme' });
      if (expand) fireEvent.click(expand);
      fireEvent.click(await tree.findByRole('button', { name: 'Expand Deploy log' }));

      await waitFor(() => expect(onIds).toHaveBeenLastCalledWith(['log']));
      const rows = await tree.findAllByTestId('knowledge-tree-sequence-item');
      expect(rows.map(row => row.textContent)).toEqual([
        expect.stringContaining('Deploy 1.84'),
        expect.stringContaining('Deploy 1.83'),
      ]);
    });
  });
});
