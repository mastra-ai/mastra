---
'@mastra/playground-ui': patch
---

The shared session panel only counts a thread's workspace when the host passes `renderViewer`, so a host without a workspace viewer shows no empty panel toggle on threads with no card.
