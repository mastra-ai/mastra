---
'@mastra/playground-ui': minor
---

Added a `hiddenSignals` chat option that leaves named signal rows out of the transcript, such as `['knowledge-scopes']`. A name matches a signal's tag, the state it writes, or a notification's kind. The agent still receives the signals and they are still saved.
