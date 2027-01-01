// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useWorkspaceViewerState } from './use-workspace-viewer-state';

const onSizeChange = () => {};

function openFiles() {
  const { result } = renderHook(() => useWorkspaceViewerState({ visible: true, readsChanges: true, onSizeChange }));
  act(() => result.current.actions.openWorkspace('files'));
  return result;
}

afterEach(() => cleanup());

describe('useWorkspaceViewerState', () => {
  it('follows the agent into a file and opens the folders above it', () => {
    const viewer = openFiles();

    act(() => viewer.current.actions.followTo('src/chat/use-chat.ts'));

    expect(viewer.current).toMatchObject({
      following: true,
      filePath: 'src/chat/use-chat.ts',
      openFolders: { src: true, 'src/chat': true },
    });
  });

  it('stops following once the reader picks a file, goes back to the tree or opens the changes', () => {
    const viewer = openFiles();
    const { actions } = viewer.current;

    for (const leave of [() => actions.openFile('b.ts'), actions.showTree, () => actions.showView('changes')]) {
      act(() => actions.setFollowing(true));
      act(leave);
      expect(viewer.current.following).toBe(false);
    }
  });

  it('follows again when the reader comes back to the workspace from the overview', () => {
    const viewer = openFiles();
    const { actions } = viewer.current;

    act(() => actions.openFile('b.ts'));
    act(() => actions.showOverview());
    act(() => actions.openWorkspace('files'));

    expect(viewer.current.following).toBe(true);
  });
});
