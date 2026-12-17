---
'@mastra/core': patch
---

Fixed `listActiveRuns()` and `recoverActiveRuns()` missing a durable agent run that stayed running while other runs finished during the scan. Runs that start or finish while the list is being built no longer push a still-running run past the end of a storage batch, a run is no longer listed twice, and a pending run that starts running during the scan is still listed.
