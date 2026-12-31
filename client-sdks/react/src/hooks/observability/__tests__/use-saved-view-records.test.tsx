// @vitest-environment jsdom
import type { SavedViewPage, SavedViewState } from '@mastra/core/storage';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { SavedViewNameTakenError } from '../saved-views-source';
import type { SavedViewRecord, SavedViewsSource } from '../saved-views-source';
import { useSavedViewRecords } from '../use-saved-view-records';

const errorsView: SavedViewState = {
  schemaVersion: 1,
  page: 'traces',
  filters: [{ fieldId: 'status', value: 'error' }],
};
const slowView: SavedViewState = {
  schemaVersion: 1,
  page: 'traces',
  filters: [{ fieldId: 'duration', value: '5000' }],
};

const newestUpdatedFirst = (left: SavedViewRecord, right: SavedViewRecord) =>
  Date.parse(right.updatedAt) - Date.parse(left.updatedAt);

/** A store that keeps views in memory, lists them newest-updated first and rejects a name already used on the page. */
function createSource(initial: SavedViewRecord[] = []) {
  let records = [...initial];
  let clock = 0;
  const stamp = () => new Date(Date.UTC(2026, 9, 1, 0, 0, (clock += 1))).toISOString();
  const source: SavedViewsSource = {
    list: async (page: SavedViewPage) =>
      records.filter(record => record.state.page === page).toSorted(newestUpdatedFirst),
    create: async ({ name, state }) => {
      if (records.some(record => record.name === name)) throw new SavedViewNameTakenError();
      const record = { id: `view-${records.length + 1}`, name, state, updatedAt: stamp() };
      records = [record, ...records];
      return record;
    },
    update: async (id, patch) => {
      const current = records.find(record => record.id === id);
      if (!current) throw new Error(`No view ${id}`);
      const record = { ...current, ...patch, updatedAt: stamp() };
      records = records.map(item => (item.id === id ? record : item));
      return record;
    },
    remove: async id => {
      records = records.filter(record => record.id !== id);
    },
  };
  return source;
}

function Wrapper({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

const errors: SavedViewRecord = {
  id: 'view-errors',
  name: 'Errors',
  state: errorsView,
  updatedAt: '2026-10-01T00:00:00.000Z',
};

afterEach(cleanup);

describe('useSavedViewRecords', () => {
  describe('when the host gives no source', () => {
    it('has nothing to show', () => {
      const { result } = renderHook(() => useSavedViewRecords({ page: 'traces' }), { wrapper: Wrapper });

      expect(result.current).toBeUndefined();
    });
  });

  describe('when the source holds views', () => {
    it("lists the page's views", async () => {
      const source = createSource([errors]);
      const { result } = renderHook(() => useSavedViewRecords({ source, page: 'traces' }), { wrapper: Wrapper });

      await waitFor(() => expect(result.current?.records.map(record => record.name)).toEqual(['Errors']));
    });
  });

  describe('when a view is created', () => {
    it('shows it as soon as the source stores it', async () => {
      const source = createSource([errors]);
      const { result } = renderHook(() => useSavedViewRecords({ source, page: 'traces' }), { wrapper: Wrapper });
      await waitFor(() => expect(result.current?.records).toHaveLength(1));

      await act(() => result.current?.create({ name: 'Slow', state: slowView }));

      await waitFor(() => expect(result.current?.records.map(record => record.name)).toEqual(['Slow', 'Errors']));
    });
  });

  describe('when an older view is updated before the list refreshes', () => {
    it('moves it to the top, newest-updated first', async () => {
      const older: SavedViewRecord = {
        id: 'view-older',
        name: 'Slow',
        state: slowView,
        updatedAt: '2026-09-01T00:00:00.000Z',
      };
      const source = createSource([errors, older]);
      let holdListing = false;
      const slowToRefresh: SavedViewsSource = {
        ...source,
        list: page => (holdListing ? new Promise<SavedViewRecord[]>(() => {}) : source.list(page)),
      };
      const { result } = renderHook(() => useSavedViewRecords({ source: slowToRefresh, page: 'traces' }), {
        wrapper: Wrapper,
      });
      await waitFor(() => expect(result.current?.records.map(record => record.name)).toEqual(['Errors', 'Slow']));

      holdListing = true;
      await act(() => result.current?.update('view-older', { name: 'Slow runs' }));

      await waitFor(() => expect(result.current?.records.map(record => record.name)).toEqual(['Slow runs', 'Errors']));
    });
  });

  describe('when the source refuses a write', () => {
    it('rejects it and keeps the listed views', async () => {
      const source = createSource([errors]);
      const { result } = renderHook(() => useSavedViewRecords({ source, page: 'traces' }), { wrapper: Wrapper });
      await waitFor(() => expect(result.current?.records).toHaveLength(1));

      await expect(result.current?.create({ name: 'Errors', state: slowView })).rejects.toBeInstanceOf(
        SavedViewNameTakenError,
      );

      await waitFor(() => expect(result.current?.records.map(record => record.name)).toEqual(['Errors']));
    });
  });

  describe('when a view is renamed, then removed', () => {
    it('applies both through the source', async () => {
      const source = createSource([errors]);
      const { result } = renderHook(() => useSavedViewRecords({ source, page: 'traces' }), { wrapper: Wrapper });
      await waitFor(() => expect(result.current?.records).toHaveLength(1));

      await act(() => result.current?.update('view-errors', { name: 'All errors' }));
      await waitFor(() => expect(result.current?.records.map(record => record.name)).toEqual(['All errors']));

      await act(() => result.current?.remove('view-errors'));
      await waitFor(() => expect(result.current?.records).toEqual([]));
    });
  });
});
