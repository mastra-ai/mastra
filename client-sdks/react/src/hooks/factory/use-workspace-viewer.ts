import type {
  WorkspaceChangePatches,
  WorkspaceChanges,
  WorkspaceChangesScope,
  WorkspaceFile,
  WorkspaceFileIndex,
  WorkspaceTreeListing,
} from '@mastra/client-js';
import type { UseQueryResult } from '@tanstack/react-query';
import { hashKey, useIsFetching, useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';

import { useFactoryWeb } from './context';
import {
  useWorkspaceChanges,
  useWorkspaceFile,
  useWorkspaceFileIndex,
  useWorkspacePatches,
  useWorkspaceTree,
  useWorkspaceTrees,
  workspaceFileIndexQueryOptions,
} from './use-factory-web';
import { factoryWebKeys } from './web-keys';

/** A part of the workspace: not asked for, still read, failed, or ready with what it holds. */
export type WorkspaceRead<T> =
  | { status: 'idle' }
  | { status: 'pending' }
  | {
      status: 'failed';
      message: string;
      /** Being read again. */
      refreshing: boolean;
    }
  | {
      status: 'ready';
      value: T;
      /** When it was read, in epoch milliseconds: a later read moves it on, even one that found nothing new. */
      readAt: number;
      /** Being read again. */
      refreshing: boolean;
    };

/** What the viewer has on screen, so only that is read: `state.needs` from playground-ui's `useWorkspaceViewerState`. */
export interface WorkspaceViewerNeeds {
  /** The branch's changes, without their diffs. */
  changes: boolean;
  /** The changes with their diffs, of the branch or only the uncommitted ones. */
  patches: WorkspaceChangesScope | undefined;
  /** The workspace's top level, and the folders open in it. */
  tree: boolean;
  folders: readonly string[];
  /** Every file's path, for finding one by name. */
  index: boolean;
  /** The file shown. */
  file: string | undefined;
}

/** A session's workspace as its viewer draws it: playground-ui's `WorkspaceViewer` takes it as `data`. */
export interface WorkspaceViewerData {
  changes: WorkspaceRead<WorkspaceChanges>;
  patches: WorkspaceRead<WorkspaceChangePatches>;
  root: WorkspaceRead<WorkspaceTreeListing>;
  /** The open folders' listings by path. */
  folders: ReadonlyMap<string, WorkspaceRead<WorkspaceTreeListing>>;
  index: WorkspaceRead<WorkspaceFileIndex>;
  file: WorkspaceRead<WorkspaceFile>;
  /** Something on screen is being read again. */
  refreshing: boolean;
  /** Reads everything on screen again. */
  refresh: () => void;
  /** Reads the file index ahead of a search. */
  prefetchIndex: () => void;
}

const IDLE = { status: 'idle' } as const;
const PENDING = { status: 'pending' } as const;

type QueryState<T> = Pick<UseQueryResult<T>, 'data' | 'error' | 'isFetching' | 'dataUpdatedAt'>;

function workspaceRead<T>({ data, error, isFetching, dataUpdatedAt }: QueryState<T>): WorkspaceRead<T> {
  if (error) return { status: 'failed', message: error.message, refreshing: isFetching };
  if (data !== undefined) return { status: 'ready', value: data, readAt: dataUpdatedAt, refreshing: isFetching };
  return isFetching ? PENDING : IDLE;
}

const readListings = (listings: UseQueryResult<WorkspaceTreeListing>[]) =>
  listings.map(listing => workspaceRead<WorkspaceTreeListing>(listing));

const NO_FOLDERS: readonly string[] = [];

/**
 * Reads what a session's workspace viewer has on screen, live from its sandbox. Pass the result as `data` to
 * playground-ui's `WorkspaceViewer`. Any host whose client reaches the `/workspace/*` routes can use it, under
 * whatever base path its `FactoryWebBasePathProvider` sets.
 */
export function useWorkspaceViewer(workspacePath: string, needs: WorkspaceViewerNeeds): WorkspaceViewerData {
  const queryClient = useQueryClient();
  const web = useFactoryWeb();
  const changes = workspaceRead<WorkspaceChanges>(useWorkspaceChanges(workspacePath, { enabled: needs.changes }));
  const patches = workspaceRead<WorkspaceChangePatches>(
    useWorkspacePatches(workspacePath, needs.patches ?? 'branch', { enabled: needs.patches !== undefined }),
  );
  const root = workspaceRead(useWorkspaceTree(workspacePath, '', { enabled: needs.tree }));
  const index = workspaceRead(useWorkspaceFileIndex(workspacePath, { enabled: needs.index }));
  const file = workspaceRead<WorkspaceFile>(
    useWorkspaceFile(workspacePath, needs.file, { enabled: needs.file !== undefined }),
  );

  const listed = needs.tree ? needs.folders : NO_FOLDERS;
  const listings = useWorkspaceTrees(workspacePath, listed, { combine: readListings });
  const folders = useMemo(
    () => new Map(listed.map((path, at) => [path, listings[at] ?? PENDING] as const)),
    [listed, listings],
  );

  // The index is read again along with the tree, but shows only while searching.
  const indexHash = hashKey(factoryWebKeys.workspaceFileIndex(workspacePath));
  const shownTreeReads = useIsFetching({
    queryKey: factoryWebKeys.workspaceTreeScope(workspacePath),
    predicate: query => needs.index || query.queryHash !== indexHash,
  });
  const isRefreshing = (read: WorkspaceRead<unknown>) => read.status === 'ready' && read.refreshing;

  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: factoryWebKeys.workspaceTreeScope(workspacePath) });
    void queryClient.invalidateQueries({ queryKey: factoryWebKeys.workspaceChanges(workspacePath) });
    void queryClient.invalidateQueries({ queryKey: factoryWebKeys.workspaceFileScope(workspacePath) });
  }, [queryClient, workspacePath]);
  const prefetchIndex = useCallback(
    () => void queryClient.prefetchQuery(workspaceFileIndexQueryOptions(web, workspacePath)),
    [queryClient, web, workspacePath],
  );

  return {
    changes,
    patches,
    root,
    folders,
    index,
    file,
    refreshing: (needs.tree && shownTreeReads > 0) || isRefreshing(patches) || isRefreshing(file),
    refresh,
    prefetchIndex,
  };
}
