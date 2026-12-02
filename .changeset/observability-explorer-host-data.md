---
'@mastra/mcp-apps-components': patch
---

The observability explorer app now loads the traces, spans and threads its tabs show, and draws a loading placeholder or error in each part's place until they arrive. A server that can't report its store's capabilities still lists its traces instead of loading forever. The thread drawer shows each turn's messages, spans and span details. It no longer shows Feedback or Scores tabs, which the app's tools could not serve.
