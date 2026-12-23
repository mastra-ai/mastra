import type { SavedViewPage, SavedViewState } from '@mastra/core/storage';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { savedViewsQueryKey } from './saved-views-source';
import type { SavedViewRecord, SavedViewsSource } from './saved-views-source';

const NO_SCOPE: readonly unknown[] = [];
const NO_RECORDS: SavedViewRecord[] = [];

const newestUpdatedFirst = (left: SavedViewRecord, right: SavedViewRecord) =>
  Date.parse(right.updatedAt) - Date.parse(left.updatedAt);

/**
 * The list with `record` written in, kept newest-updated first like `SavedViewsSource.list`, so an updated view
 * moves to the top before the refetch lands (or when it fails).
 */
const upsertRecord = (list: SavedViewRecord[], record: SavedViewRecord) =>
  [record, ...list.filter(item => item.id !== record.id)].toSorted(newestUpdatedFirst);

export type UseSavedViewRecordsArgs = {
  /** Where the views are stored; without one there is nothing to list or write. */
  source?: SavedViewsSource;
  page: SavedViewPage;
  /** Keeps the cached views of one scope (e.g. `['project', projectId]`) apart from another's. */
  queryKeyScope?: readonly unknown[];
};

/**
 * One page's stored views and the writes that keep them. Every write goes through the source, lands in the
 * cached list once it succeeds, and refreshes the list once it settles. A write that fails rejects with the
 * source's error (e.g. `SavedViewNameTakenError`).
 */
export type SavedViewRecords = {
  /** The page's views, newest-updated first; empty until they load. */
  records: SavedViewRecord[];
  create: (input: { name: string; state: SavedViewState }) => Promise<SavedViewRecord>;
  update: (id: string, patch: { name?: string; state?: SavedViewState }) => Promise<SavedViewRecord>;
  remove: (id: string) => Promise<void>;
};

/**
 * The saved views of one observability page, listed and written through the host's `SavedViewsSource`.
 * `undefined` without a source, so the host shows no saved views. Pass the result to `useObservabilitySavedViews`
 * (`@mastra/playground-ui`), which applies them to the page URL.
 */
export function useSavedViewRecords({
  source,
  page,
  queryKeyScope = NO_SCOPE,
}: UseSavedViewRecordsArgs): SavedViewRecords | undefined {
  const queryClient = useQueryClient();
  const queryKey = savedViewsQueryKey(queryKeyScope, page);
  const { data: records = NO_RECORDS } = useQuery({
    queryKey,
    queryFn: source ? () => source.list(page) : skipToken,
  });

  if (!source) return undefined;

  const storeRecord = (record: SavedViewRecord) =>
    queryClient.setQueryData<SavedViewRecord[]>(queryKey, (list = []) => upsertRecord(list, record));

  const write = async <T>(task: () => Promise<T>): Promise<T> => {
    try {
      return await task();
    } finally {
      void queryClient.invalidateQueries({ queryKey });
    }
  };

  return {
    records,
    create: input =>
      write(async () => {
        const record = await source.create(input);
        storeRecord(record);
        return record;
      }),
    update: (id, patch) =>
      write(async () => {
        const record = await source.update(id, patch);
        storeRecord(record);
        return record;
      }),
    remove: id =>
      write(async () => {
        await source.remove(id);
        queryClient.setQueryData<SavedViewRecord[]>(queryKey, (list = []) => list.filter(item => item.id !== id));
      }),
  };
}
