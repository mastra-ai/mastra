---
'@mastra/opencode': minor
---

Added `/memory detach` and `/memory detach all` to the terminal UI, which hand sessions back to plain OpenCode before you remove the plugin. A session whose full history fits the model goes back unchanged. Any other session gets a compaction whose summary is its observations, which OpenCode can continue from without the plugin. `/memory attach` turns memory back on for a detached session. If you already removed the plugin, add it back, detach your sessions, then remove it again.

```text
/memory detach
/memory detach all
```
