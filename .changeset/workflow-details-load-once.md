---
'mastra': patch
---

Fixed Studio requesting a workflow's details over and over when they fail to load. The workflow page now shows the error once in a toast and keeps the graph on screen. A failed reload of the workflow list, the workflow switcher, the recent runs or the open run now keeps what was already shown instead of replacing it with an error.
