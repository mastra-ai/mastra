---
'@mastra/react': minor
---

Added `useWorkspaceViewer`, which reads a Factory session's files and changes for the `WorkspaceViewer` of `@mastra/playground-ui`. It only reads what is on screen, and goes through the host's `FactoryWebBasePathProvider`.

```tsx
const state = useWorkspaceViewerState({ visible, readsChanges, onSizeChange });
const data = useWorkspaceViewer(workspacePath, state.needs);
```
