---
'@mastra/mcp-apps-components': patch
---

The observability explorer app's Threads tab waits for a refresh of the list to finish before it loads the next page, so scrolling to the end of the list no longer cancels the refresh.
