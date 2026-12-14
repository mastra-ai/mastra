import { waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { factoryWebKeys, useWorkspaceRefresh } from '@mastra/react/hooks/factory';
import { renderHookWithProviders } from '../../../../e2e/ui/render';
import { useOnWorkspaceRunCompleted } from '@mastra/playground-ui/domains/factory/session/thread/workspace-viewer/useOnWorkspaceRunCompleted';

const WORKSPACE = 'session-1';

/** The session's run-completion signal wired to the shared workspace refresh, as the host wires it. */
function useRefreshOnRunCompletion(workspacePath: string, busy: boolean) {
  useOnWorkspaceRunCompleted(workspacePath, busy, useWorkspaceRefresh().onWorkspaceRunCompleted);
}

describe('workspace refresh on run completion', () => {
  it('invalidates workspace changes, file contents, and listed folders when the agent becomes idle', async () => {
    const { client, rerender } = renderHookWithProviders(({ busy }) => useRefreshOnRunCompletion(WORKSPACE, busy), {
      initialProps: { busy: false },
    });
    const changesKey = factoryWebKeys.workspaceChanges(WORKSPACE);
    const treeKey = factoryWebKeys.workspaceTree(WORKSPACE, 'src');
    const fileKey = factoryWebKeys.workspaceFile(WORKSPACE, 'src/agent.ts');
    client.setQueryData(changesKey, { workspacePath: WORKSPACE, available: true, changes: [] });
    client.setQueryData(treeKey, { workspacePath: WORKSPACE, path: 'src', available: true, entries: [] });
    client.setQueryData(fileKey, { workspacePath: WORKSPACE, path: 'src/agent.ts' });

    rerender({ busy: true });
    rerender({ busy: false });

    await waitFor(() => {
      expect(client.getQueryState(changesKey)?.isInvalidated).toBe(true);
      expect(client.getQueryState(treeKey)?.isInvalidated).toBe(true);
      expect(client.getQueryState(fileKey)?.isInvalidated).toBe(true);
    });
  });
});
