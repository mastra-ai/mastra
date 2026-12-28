import { useQuery } from '@tanstack/react-query';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { factoryWebKeys, useWorkspaceRefresh } from '@mastra/react/hooks/factory';
import { renderHookWithProviders } from '../../../../e2e/ui/render';
import type { TimelineEntry } from '@mastra/playground-ui/domains/factory/session/thread/chat/services/transcript';
import { useOnWorkspaceFilesChanged } from '@mastra/playground-ui/domains/factory/session/thread/workspace-viewer/useOnWorkspaceFilesChanged';

/** The session's file-change signal wired to the shared workspace refresh, as the host wires it. */
function useRefreshFilesOnToolCalls(workspacePath: string, transcript: readonly TimelineEntry[]) {
  useOnWorkspaceFilesChanged(workspacePath, transcript, useWorkspaceRefresh().onWorkspaceFilesChanged);
}

const WORKSPACE = 'session-1';
const NO_ENTRIES: TimelineEntry[] = [];

function toolMessage(id: string, toolName: string, state: 'call' | 'result'): TimelineEntry {
  return {
    kind: 'message',
    id: `message-${id}`,
    message: {
      id: `message-${id}`,
      role: 'assistant',
      createdAt: new Date(0),
      content: {
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation:
              state === 'result'
                ? { state, toolCallId: id, toolName, args: { path: 'src/a.ts' }, result: 'ok' }
                : { state, toolCallId: id, toolName, args: { path: 'src/a.ts' } },
          },
        ],
      },
    },
  };
}

function seed(client: QueryClient) {
  const shown = [factoryWebKeys.workspaceTree(WORKSPACE, 'src'), factoryWebKeys.workspaceFile(WORKSPACE, 'src/a.ts')];
  const leftForLater = [
    factoryWebKeys.workspaceChanges(WORKSPACE),
    factoryWebKeys.workspacePatches(WORKSPACE, 'branch'),
    factoryWebKeys.workspacePatches(WORKSPACE, 'uncommitted'),
  ];
  for (const key of [...shown, ...leftForLater]) client.setQueryData(key, {});
  const stale = (keys: readonly QueryKey[]) => keys.map(key => client.getQueryState(key)?.isInvalidated);
  return { shownStale: () => stale(shown), leftForLaterStale: () => stale(leftForLater) };
}

const SHOWN_FRESH = [false, false];
const SHOWN_STALE = [true, true];
const LEFT_FRESH = [false, false, false];

describe('workspace refresh on file-changing tool calls', () => {
  it('marks the folders and the open file stale when a file-changing tool finishes, and leaves the changes for later', () => {
    const { client, rerender } = renderHookWithProviders(
      ({ entries }) => useRefreshFilesOnToolCalls(WORKSPACE, entries),
      { initialProps: { entries: NO_ENTRIES } },
    );
    const { shownStale, leftForLaterStale } = seed(client);

    rerender({ entries: [toolMessage('t1', 'write_file', 'call')] });
    expect(shownStale()).toEqual(SHOWN_FRESH);

    rerender({ entries: [toolMessage('t1', 'write_file', 'result')] });
    expect(shownStale()).toEqual(SHOWN_STALE);
    expect(leftForLaterStale()).toEqual(LEFT_FRESH);
  });

  it('marks the file index stale without reading it again, even while Go to file shows it', async () => {
    const fileIndex = factoryWebKeys.workspaceFileIndex(WORKSPACE);
    const { client, rerender } = renderHookWithProviders(
      ({ entries }) => {
        useRefreshFilesOnToolCalls(WORKSPACE, entries);
        return useQuery({ queryKey: fileIndex, queryFn: () => ({}) });
      },
      { initialProps: { entries: NO_ENTRIES } },
    );
    await waitFor(() => expect(client.getQueryState(fileIndex)?.status).toBe('success'));

    rerender({ entries: [toolMessage('t1', 'write_file', 'result')] });

    expect(client.getQueryState(fileIndex)?.isInvalidated).toBe(true);
    expect(client.isFetching({ queryKey: fileIndex })).toBe(0);
  });

  it('treats a finished shell command as a possible file change', () => {
    const { client, rerender } = renderHookWithProviders(
      ({ entries }) => useRefreshFilesOnToolCalls(WORKSPACE, entries),
      { initialProps: { entries: NO_ENTRIES } },
    );
    const { shownStale } = seed(client);

    rerender({ entries: [toolMessage('t1', 'execute_command', 'result')] });

    expect(shownStale()).toEqual(SHOWN_STALE);
  });

  it('ignores reads, and tool calls already finished when the thread opened', () => {
    const { client, rerender } = renderHookWithProviders(
      ({ entries }) => useRefreshFilesOnToolCalls(WORKSPACE, entries),
      { initialProps: { entries: [toolMessage('old', 'write_file', 'result')] } },
    );
    const { shownStale } = seed(client);

    rerender({ entries: [toolMessage('old', 'write_file', 'result'), toolMessage('t2', 'view', 'result')] });

    expect(shownStale()).toEqual(SHOWN_FRESH);
  });
});
