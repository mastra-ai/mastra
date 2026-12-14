---
'@mastra/core': patch
---

Agents whose input processors only implement `processInputStep` no longer start an extra, pass-through processor workflow run before the model call. The per-step run is unchanged, and custom processor workflows still run in both phases.
