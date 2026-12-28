import { useEffect, useRef } from 'react';

/** Calls `onCompleted` with the workspace when a run in it goes from busy to idle. */
export function useOnWorkspaceRunCompleted(
  workspacePath: string | undefined,
  busy: boolean,
  onCompleted: ((workspacePath: string) => void) | undefined,
) {
  const previous = useRef({ workspacePath, busy });

  useEffect(() => {
    const runCompleted = previous.current.workspacePath === workspacePath && previous.current.busy && !busy;
    previous.current = { workspacePath, busy };

    if (runCompleted && workspacePath) onCompleted?.(workspacePath);
  }, [busy, onCompleted, workspacePath]);
}
