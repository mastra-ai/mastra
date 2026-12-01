---
'@mastra/react': patch
---

Fixed chat showing an answer twice after the thread stream reconnects mid-run. The server replays the in-flight run from its first chunk; the replayed `start` now resets that message instead of appending reasoning and text parts again.
