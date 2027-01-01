---
'@mastra/playground-ui': minor
---

Added `WorkspaceViewer`, the Factory session's workspace beside the chat: file tree, whole file with its added lines, diffs and search. It fetches nothing itself, so any host can show it over its own data and sandbox controls.

```tsx
import { useWorkspaceViewerState, WorkspaceViewer } from '@mastra/playground-ui/domains/factory';
import { useWorkspaceViewer } from '@mastra/react/hooks/factory';

function SessionWorkspace({ workspacePath, visible, readsChanges, onSizeChange, page }) {
  const state = useWorkspaceViewerState({ visible, readsChanges, onSizeChange });
  const data = useWorkspaceViewer(workspacePath, state.needs);

  return (
    <WorkspaceViewer state={state} data={data} page={page} unavailable={reason => <SandboxUnavailable reason={reason} />} />
  );
}
```
