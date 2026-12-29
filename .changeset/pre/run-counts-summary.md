---
'@mastra/server': patch
---

Fixed the workflow run counts endpoint loading the full state of every running and suspended run. It now reads only a short summary of each run, so counting stays fast when runs hold a lot of data.
