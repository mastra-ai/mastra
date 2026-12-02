---
'@mastra/playground-ui': patch
---

Fixed picking a model or thinking level on a new managed-agent session before its first message. The model picker, `/model` and `/think` now work on the draft, the first message runs on that pick, and the new session keeps it.
