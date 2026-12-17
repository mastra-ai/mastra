// @vitest-environment jsdom
import type { DatasetItem } from '@mastra/client-js';
import { useDatasetMutations } from '@mastra/react/hooks/datasets';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { DatasetItemPanel } from '../dataset-item-panel';
import type { DatasetItemPanelItemProps } from '../dataset-item-panel';

import { baseItem, itemWithMocks, itemWithScorers, itemWithUuid } from './fixtures/dataset-item-panel';
import { TestLinkProvider } from '@/test/link-provider';
import { server } from '@/test/msw-server';
import { recordRequests } from '@/test/record-requests';
import { renderWithProviders, TEST_BASE_URL } from '@/test/render';
import { toast } from '@/utils/toast';

vi.mock('@/utils/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

/** The item as a host renders it: the host saves and deletes it through its own client. */
function StudioItemPanel({ item, onClose = vi.fn() }: { item: DatasetItem; onClose?: () => void }) {
  const { updateItem, deleteItem } = useDatasetMutations();
  return (
    <DatasetItemPanel itemId={item.id} onClose={onClose}>
      <DatasetItemPanel.Item
        item={item}
        onUpdate={async params => {
          await updateItem.mutateAsync({ datasetId: item.datasetId, itemId: item.id, ...params });
        }}
        onDelete={async () => {
          await deleteItem.mutateAsync({ datasetId: item.datasetId, itemId: item.id });
        }}
      />
    </DatasetItemPanel>
  );
}

const renderPanel = (item: DatasetItem, navigate: (path: string) => void = () => {}) =>
  renderWithProviders(
    <TestLinkProvider navigate={navigate}>
      <StudioItemPanel item={item} />
    </TestLinkProvider>,
  );

const renderPurePanel = (props: Partial<DatasetItemPanelItemProps> = {}) => {
  const onClose = vi.fn();
  renderWithProviders(
    <TestLinkProvider>
      <DatasetItemPanel itemId={baseItem.id} onClose={onClose}>
        <DatasetItemPanel.Item item={baseItem} onUpdate={vi.fn()} onDelete={vi.fn()} {...props} />
      </DatasetItemPanel>
    </TestLinkProvider>,
  );
  return { onClose };
};

const openActions = () => fireEvent.click(screen.getByRole('button', { name: 'Open actions menu' }));

const enterEditMode = async () => {
  openActions();
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit' }));
};

describe('DatasetItemPanel', () => {
  describe('when the host hands it an item', () => {
    it('sends no request of its own', () => {
      const requests = recordRequests();

      renderPurePanel();

      expect(screen.getByText('Dataset item')).toBeTruthy();
      expect(requests).toEqual([]);
    });

    it('renders persisted tool mocks', () => {
      renderPanel(itemWithMocks);

      expect(screen.getByText('Tool Mocks')).toBeTruthy();
      expect(screen.getByText(/getWeather/)).toBeTruthy();
    });

    it('opens the versions history from the actions menu, with the item version pre-selected', async () => {
      const navigate = vi.fn<(path: string) => void>();
      renderPanel(baseItem, navigate);

      openActions();
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Item versions' }));

      expect(navigate).toHaveBeenCalledWith(`/datasets/ds-1/items/${baseItem.id}/versions?version=1`);
    });

    it('titles the panel like experiment results, without the id', () => {
      renderPanel(itemWithUuid);

      expect(screen.getByText('Dataset item')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /^0bbd9730-e38/ })).toBeNull();
    });
  });

  describe('when the host offers the neighbouring items', () => {
    it('moves to them', () => {
      const onNext = vi.fn();
      renderPurePanel({ onNext });

      fireEvent.click(screen.getByRole('button', { name: 'Go to next item' }));

      expect(onNext).toHaveBeenCalledTimes(1);
    });
  });

  describe('when an item with a scorer override is edited', () => {
    it('saves without touching its scorers', async () => {
      const capture = vi.fn<(body: unknown) => void>();
      server.use(
        http.patch(`${TEST_BASE_URL}/api/datasets/ds-1/items/item-1`, async ({ request }) => {
          capture(await request.json());
          return HttpResponse.json({ ...itemWithScorers, datasetVersion: 2 });
        }),
      );
      renderPanel(itemWithScorers);
      await enterEditMode();

      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

      await waitFor(() => expect(capture).toHaveBeenCalledTimes(1));
      expect(capture.mock.calls[0]?.[0]).not.toHaveProperty('scorerIds');
    });
  });

  describe('when another editor saves the same item first', () => {
    it('sends the version the reviewer opened and keeps the draft after a conflict', async () => {
      const capture = vi.fn<(body: unknown) => void>();
      server.use(
        http.patch(`${TEST_BASE_URL}/api/datasets/ds-1/items/item-1`, async ({ request }) => {
          capture(await request.json());
          return HttpResponse.json({ error: 'Item changed' }, { status: 409 });
        }),
      );
      const { rerender } = renderPanel({ ...baseItem, groundTruth: 'draft' });
      await enterEditMode();
      rerender(
        <TestLinkProvider>
          <StudioItemPanel item={{ ...baseItem, datasetVersion: 2, groundTruth: 'new answer' }} />
        </TestLinkProvider>,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

      await waitFor(() =>
        expect(capture).toHaveBeenCalledWith(expect.objectContaining({ expectedItemVersion: 1, groundTruth: 'draft' })),
      );
      expect(await screen.findByText('This item changed while you were editing')).toBeTruthy();
      const latest = screen.getByRole('link', { name: 'View latest version in a new tab' });
      expect(latest.getAttribute('href')).toBe('/datasets/ds-1/items/item-1');
      expect(latest.getAttribute('target')).toBe('_blank');
      expect(screen.getByRole('button', { name: 'Save changes' }).hasAttribute('disabled')).toBe(true);
      expect(screen.getByRole('textbox', { name: 'Ground Truth (JSON, optional)' }).textContent).toContain('draft');
    });
  });

  describe('when Core or storage cannot check versions', () => {
    it('only saves unconditionally after the reviewer explicitly chooses to do so', async () => {
      const requests: unknown[] = [];
      server.use(
        http.patch(`${TEST_BASE_URL}/api/datasets/ds-1/items/item-1`, async ({ request }) => {
          requests.push(await request.json());
          if (requests.length === 1) return HttpResponse.json({ error: 'Unsupported' }, { status: 501 });
          return HttpResponse.json({ ...baseItem, datasetVersion: 2 });
        }),
      );
      renderPanel({ ...baseItem, groundTruth: 'draft' });
      await enterEditMode();
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

      const save = await screen.findByRole('button', { name: 'Save without checking' });
      expect(screen.getByRole('alert').textContent).toContain('Upgrade');
      expect(requests).toEqual([expect.objectContaining({ expectedItemVersion: 1, groundTruth: 'draft' })]);
      fireEvent.click(save);
      await waitFor(() => expect(screen.queryByText('Edit Item')).toBeNull());
      expect(requests).toHaveLength(2);
      expect(requests[1]).toMatchObject({ groundTruth: 'draft' });
      expect(requests[1]).not.toHaveProperty('expectedItemVersion');
    });
  });

  describe('when the host refuses the edit with schema errors', () => {
    it('shows them on the field and stays in edit mode', async () => {
      const schemaError = new Error(
        'HTTP error! status: 400 - {"error":"Validation failed","field":"input","errors":[{"path":"/q","message":"must be a number"}]}',
      );
      renderPurePanel({ onUpdate: () => Promise.reject(schemaError) });
      await enterEditMode();

      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

      expect(await screen.findByText(/must be a number/)).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Save changes' })).toBeTruthy();
    });
  });

  describe('when the item expects a falsy answer', () => {
    it('shows it in the editor instead of leaving the editor empty', async () => {
      renderPurePanel({ item: { ...baseItem, groundTruth: 0 } });
      await enterEditMode();

      const editor = screen.getByRole('textbox', { name: 'Ground Truth (JSON, optional)' });
      expect(editor.textContent).toBe('0');
    });
  });

  describe('when the item is deleted', () => {
    it('asks first, deletes it through the host and closes', async () => {
      const onDelete = vi.fn<() => Promise<void>>(async () => {});
      const { onClose } = renderPurePanel({ onDelete });

      openActions();
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete item' }));
      fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Yes, delete' }));

      await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(toast.success).toHaveBeenCalledWith('Item deleted successfully');
    });
  });

  describe('when the host is still loading the item', () => {
    it('keeps the panel open with a loading body', () => {
      renderWithProviders(
        <DatasetItemPanel itemId="item-9" onClose={vi.fn()}>
          <DatasetItemPanel.Loading />
        </DatasetItemPanel>,
      );

      expect(screen.getByText('Dataset item')).toBeTruthy();
      expect(screen.getByRole('button', { name: /Close/ })).toBeTruthy();
    });
  });

  describe('when the host found no such item', () => {
    it('says so', () => {
      renderWithProviders(
        <DatasetItemPanel itemId="item-9" onClose={vi.fn()}>
          <DatasetItemPanel.NotFound>No loaded item "item-9".</DatasetItemPanel.NotFound>
        </DatasetItemPanel>,
      );

      expect(screen.getByText('No loaded item "item-9".')).toBeTruthy();
    });
  });
});
