// @vitest-environment jsdom
import type { DatasetItem } from '@mastra/client-js';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DatasetItems, DatasetItemsLayout } from '../index';
import type { DatasetItemsSelectionMenuProps } from '../index';
import { twoItems } from './fixtures/dataset-items';
import { useItemSelection } from '@/domains/datasets/hooks/use-item-selection';
import { TestLinkProvider } from '@/test/link-provider';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders } from '@/test/render';
import { toast } from '@/utils/toast';

vi.mock('@/utils/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

type HostProps = DatasetItemsSelectionMenuProps & {
  items?: DatasetItem[];
  /** The debounced search the items reflect. */
  search?: string;
  isOldVersion?: boolean;
  onAdd?: () => void;
  onItemClick?: (itemId: string) => void;
};

/** The items section as a host composes it once its items have loaded. */
function ItemsHost({
  items = twoItems,
  search = '',
  isOldVersion = false,
  onAdd = vi.fn(),
  onItemClick = vi.fn(),
  ...menu
}: HostProps) {
  const selection = useItemSelection();
  const newItemMenu = !isOldVersion && (
    <DatasetItems.NewItemMenu onAdd={onAdd} onImportCsv={vi.fn()} onImportJson={vi.fn()} />
  );

  if (items.length === 0 && !search) {
    return (
      <DatasetItemsLayout
        toolbar={<DatasetItems.Toolbar />}
        list={<DatasetItems.Empty onAdd={onAdd} onImportCsv={vi.fn()} onImportJson={vi.fn()} />}
      />
    );
  }

  return (
    <DatasetItems items={items} selection={selection} datasetName="My dataset">
      <DatasetItemsLayout
        toolbar={
          <DatasetItems.Toolbar
            start={<DatasetItems.Search value={search} onChange={vi.fn()} />}
            end={
              <>
                <DatasetItems.SelectionMenu {...menu} />
                {newItemMenu}
              </>
            }
          />
        }
        list={
          <DatasetItems.List selectable={!isOldVersion} onItemClick={onItemClick}>
            {items.length === 0 && <DatasetItems.NoMatch />}
          </DatasetItems.List>
        }
      />
    </DatasetItems>
  );
}

const renderItems = (props: HostProps = {}) =>
  renderWithProviders(
    <TestLinkProvider>
      <ItemsHost {...props} />
    </TestLinkProvider>,
  );

const check = (itemId: string) => fireEvent.click(screen.getByLabelText(`Select item ${itemId}`));
const openSelectionMenu = (count = 1) => fireEvent.click(screen.getByRole('button', { name: `${count} selected` }));

describe('DatasetItems', () => {
  describe('when the host hands it loaded items', () => {
    it('sends no request of its own', () => {
      const requests = recordRequests();

      renderItems();

      expect(screen.getByText('item-a')).toBeTruthy();
      expect(requests).toEqual([]);
    });

    it('reports the clicked item', () => {
      const onItemClick = vi.fn<(itemId: string) => void>();
      renderItems({ onItemClick });

      fireEvent.click(screen.getByText('item-b'));

      expect(onItemClick).toHaveBeenCalledWith('item-b');
    });
  });

  describe('when the items belong to the current version', () => {
    it('offers checkboxes', () => {
      renderItems();

      expect(screen.getByLabelText('Select all items')).toBeTruthy();
      expect(screen.getByLabelText('Select item item-a')).toBeTruthy();
    });

    it('keeps the New item button next to the selection menu', () => {
      renderItems();

      check('item-a');

      expect(screen.getByRole('button', { name: /New item/ })).toBeTruthy();
      expect(screen.getByRole('button', { name: '1 selected' })).toBeTruthy();
    });

    it('names the import menu after what it opens', () => {
      renderItems();

      expect(screen.getByRole('button', { name: 'Import items' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Dataset actions menu' })).toBeNull();
    });

    it('triggers the add item action once when pressing C', () => {
      const onAdd = vi.fn();
      renderItems({ onAdd });

      fireEvent.keyDown(window, { key: 'c' });

      expect(onAdd).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the items belong to an older version', () => {
    it('offers no checkbox', () => {
      renderItems({ isOldVersion: true });

      expect(screen.queryByLabelText('Select all items')).toBeNull();
      expect(screen.queryByLabelText('Select item item-a')).toBeNull();
    });

    it('does not bind C', () => {
      const onAdd = vi.fn();
      renderItems({ isOldVersion: true, onAdd });

      fireEvent.keyDown(window, { key: 'c' });

      expect(onAdd).not.toHaveBeenCalled();
    });
  });

  describe('when items are checked', () => {
    it('collects every action the host offers in a single menu', () => {
      renderItems({ onCreateDataset: vi.fn(), onCopyToDataset: vi.fn(), onDeleteItems: vi.fn() });

      check('item-a');
      openSelectionMenu();

      expect(screen.getByText('Export CSV')).toBeTruthy();
      expect(screen.getByText('Export JSON')).toBeTruthy();
      expect(screen.getByText('Create dataset from items')).toBeTruthy();
      expect(screen.getByText('Copy items to dataset')).toBeTruthy();
      expect(screen.getByText('Delete items')).toBeTruthy();
    });

    it('hides the actions the host does not offer', () => {
      renderItems();

      check('item-a');
      openSelectionMenu();

      expect(screen.queryByText('Delete items')).toBeNull();
      expect(screen.queryByText('Create dataset from items')).toBeNull();
      expect(screen.queryByText('Copy items to dataset')).toBeNull();
      expect(screen.getByText('Export CSV')).toBeTruthy();
    });

    it('hands the checked items to the create dataset action', () => {
      const onCreateDataset = vi.fn<(items: DatasetItem[]) => void>();
      renderItems({ onCreateDataset });

      check('item-a');
      openSelectionMenu();
      fireEvent.click(screen.getByText('Create dataset from items'));

      expect(onCreateDataset).toHaveBeenCalledWith([expect.objectContaining({ id: 'item-a' })]);
    });

    it('drops the menu once the last item is unchecked', () => {
      renderItems();

      check('item-a');
      check('item-a');

      expect(screen.queryByRole('button', { name: /selected/ })).toBeNull();
    });
  });

  describe('when the checked items are deleted', () => {
    it('asks first, then deletes them and clears the selection', async () => {
      const onDeleteItems = vi.fn<(itemIds: string[]) => Promise<void>>(async () => {});
      renderItems({ onDeleteItems });

      check('item-a');
      check('item-b');
      openSelectionMenu(2);
      fireEvent.click(screen.getByText('Delete items'));
      const dialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

      await waitFor(() => expect(onDeleteItems).toHaveBeenCalledWith(['item-a', 'item-b']));
      await waitFor(() => expect(screen.queryByRole('button', { name: /selected/ })).toBeNull());
      expect(toast.success).toHaveBeenCalledWith('Deleted 2 items');
    });
  });

  describe('when a search hides some of the checked items', () => {
    it('confirms and deletes every checked item, not only the listed ones', async () => {
      const onDeleteItems = vi.fn<(itemIds: string[]) => Promise<void>>(async () => {});
      const { rerender } = renderItems({ onDeleteItems });

      check('item-a');
      check('item-b');
      const [alpha] = twoItems;
      rerender(
        <TestLinkProvider>
          <ItemsHost onDeleteItems={onDeleteItems} items={alpha ? [alpha] : []} search="alpha" />
        </TestLinkProvider>,
      );
      openSelectionMenu(2);
      fireEvent.click(screen.getByText('Delete items'));
      const dialog = await screen.findByRole('alertdialog');
      expect(within(dialog).getByText(/delete 2 items\?/)).toBeTruthy();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

      await waitFor(() => expect(onDeleteItems).toHaveBeenCalledWith(['item-a', 'item-b']));
      expect(toast.success).toHaveBeenCalledWith('Deleted 2 items');
    });
  });

  describe('when a search hides some of the checked items, then an action runs', () => {
    /** Checks both items, then searches so only the first one is listed. */
    const checkBothThenSearch = (props: HostProps) => {
      const { rerender } = renderItems(props);
      check('item-a');
      check('item-b');
      const [alpha] = twoItems;
      rerender(
        <TestLinkProvider>
          <ItemsHost {...props} items={alpha ? [alpha] : []} search="alpha" />
        </TestLinkProvider>,
      );
      openSelectionMenu(2);
    };

    it('exports every checked item and counts them all', async () => {
      const exported: Blob[] = [];
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        value: (blob: Blob) => {
          exported.push(blob);
          return 'blob:items';
        },
      });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} });
      checkBothThenSearch({});

      fireEvent.click(screen.getByText('Export JSON'));

      const [file] = exported;
      const rows: unknown = JSON.parse((await file?.text()) ?? '[]');
      expect(rows).toHaveLength(2);
      expect(toast.success).toHaveBeenCalledWith('Exported 2 items to JSON');
    });

    it('hands every checked item to the create dataset action', () => {
      const onCreateDataset = vi.fn<(items: DatasetItem[]) => void>();
      checkBothThenSearch({ onCreateDataset });

      fireEvent.click(screen.getByText('Create dataset from items'));

      expect(onCreateDataset).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'item-a' }),
        expect.objectContaining({ id: 'item-b' }),
      ]);
    });

    it('hands every checked item to the copy action', () => {
      const onCopyToDataset = vi.fn<(items: DatasetItem[]) => void>();
      checkBothThenSearch({ onCopyToDataset });

      fireEvent.click(screen.getByText('Copy items to dataset'));

      expect(onCopyToDataset).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'item-a' }),
        expect.objectContaining({ id: 'item-b' }),
      ]);
    });
  });

  describe('when the deletion fails', () => {
    it('keeps the confirmation open and says why', async () => {
      renderItems({ onDeleteItems: () => Promise.reject(new Error('Storage offline')) });

      check('item-a');
      openSelectionMenu();
      fireEvent.click(screen.getByText('Delete items'));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }));

      expect(await screen.findByText('Could not delete the items: Storage offline')).toBeTruthy();
      expect(screen.getByRole('alertdialog')).toBeTruthy();
    });
  });

  describe('when the dataset has no item yet', () => {
    it('shows the empty state with a docs link and no search', () => {
      renderItems({ items: [] });

      expect(screen.getByText('No items yet')).toBeTruthy();
      expect(screen.getByRole('link', { name: /Datasets documentation/ })).toBeTruthy();
      expect(screen.queryByRole('searchbox')).toBeNull();
    });

    it('opens the add item action when pressing C', () => {
      const onAdd = vi.fn();
      renderItems({ items: [], onAdd });

      fireEvent.keyDown(window, { key: 'c' });

      expect(onAdd).toHaveBeenCalledTimes(1);
    });
  });

  describe('when a search matches no item', () => {
    it('keeps the search and says nothing matches', () => {
      renderItems({ items: [], search: 'zzz' });

      expect(screen.getByRole('searchbox', { name: 'Search items' })).toBeTruthy();
      expect(screen.getByText('No items match your search')).toBeTruthy();
    });
  });

  describe('when the host loads the items', () => {
    it('shows a skeleton list', () => {
      renderWithProviders(
        <DatasetItemsLayout toolbar={<DatasetItems.Toolbar />} list={<DatasetItems.ListSkeleton />} />,
      );

      expect(screen.getByRole('status', { name: 'Loading items' })).toBeTruthy();
    });
  });

  describe('when the items failed to load', () => {
    it('says so with the reason', () => {
      renderWithProviders(<DatasetItems.Error error={new Error('Storage offline')} />);

      expect(screen.getByText('Failed to load items')).toBeTruthy();
      expect(screen.getByText('Storage offline')).toBeTruthy();
    });
  });

  describe('when the host loads the next page', () => {
    it('announces it under the rows', () => {
      const Host = () => {
        const selection = useItemSelection();
        return (
          <DatasetItems items={twoItems} selection={selection} datasetName="My dataset">
            <DatasetItems.List selectable onItemClick={vi.fn()}>
              <DatasetItems.LoadingMore />
            </DatasetItems.List>
          </DatasetItems>
        );
      };
      renderWithProviders(<Host />);

      expect(screen.getByRole('status', { name: 'Loading more items' })).toBeTruthy();
    });
  });

  describe('when the next page failed to load', () => {
    it('keeps the loaded rows and asks for the page again from "Try again"', () => {
      const onRetry = vi.fn();
      const Host = () => {
        const selection = useItemSelection();
        return (
          <DatasetItems items={twoItems} selection={selection} datasetName="My dataset">
            <DatasetItems.List selectable onItemClick={vi.fn()}>
              <DatasetItems.LoadMoreError onRetry={onRetry} />
            </DatasetItems.List>
          </DatasetItems>
        );
      };
      renderWithProviders(<Host />);

      expect(screen.getByText('item-a')).toBeTruthy();
      expect(within(screen.getByRole('alert')).getByText('Could not load more items.')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(onRetry).toHaveBeenCalledOnce();
    });
  });
});
