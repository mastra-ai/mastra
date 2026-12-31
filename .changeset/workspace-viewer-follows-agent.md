---
'@mastra/playground-ui': minor
---

`WorkspaceViewer` now follows the agent of the thread it sits beside: it opens each file the agent edits, draws the edit in place as it is typed, and stops once the reader scrolls or picks another file. Hosts get this without a change.

Set the new `agentName` of `WorkspacePanelPage` to name the agent in the viewer. `CardSessionFrame` already does.

```tsx
const page = { subject, overview, agentName: 'Code agent' };
```
