---
'@mastra/playground-ui': patch
---

Clicking a node in the Knowledge graph no longer shifts the whole explorer up when the window is short. The open page panel's content was leaking into the page's height, and focusing the clicked node scrolled the page.
