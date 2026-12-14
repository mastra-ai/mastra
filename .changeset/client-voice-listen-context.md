---
'@mastra/client-js': patch
---

Added optional request context to `agent.voice.listen()` so audio uploads can use context-selected transcription providers. The client now preserves request context entries even when the application loads multiple copies of Mastra.
