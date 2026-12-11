---
'@mastra/core': patch
---

Exported `CONTROLLER_RUN_BINDING_KEY` and the `ControllerRunBinding` type from `@mastra/core/agent-controller`, so hosts that start runs outside `Session` can record the binding another process needs to rebuild a run's tools.
