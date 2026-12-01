---
'@mastra/core': patch
---

Starting an evented workflow run, or a nested run inside one, now reads the run's resource ID and its stored header at the same time instead of one after the other, saving one storage round trip on every run start.
