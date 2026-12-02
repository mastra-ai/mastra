---
'@mastra/mcp-apps-components': patch
---

The observability explorer app now loads the traces, spans and threads its tabs show, and draws a loading placeholder or error in each part's place until they arrive. A server that can't report its store's capabilities still lists its traces instead of loading forever. The thread drawer shows each turn's messages, spans and span details. It no longer shows Feedback or Scores tabs, which the app's tools could not serve. The trace view keeps the rows you collapsed while the rest of a long trace loads, shows a span you open again right away, and says when a span's details fail to load. Scrolling the trace, span and thread lists no longer cancels a refresh, and an older page of a thread that fails to load keeps the turns already shown. The trace view reloads a trace's later pages when the same trace is handed again, keeps a loaded trace on screen when a refresh fails, and offers a retry when the trace list fails.
