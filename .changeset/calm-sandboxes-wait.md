---
'@mastra/core': patch
---

Fixed commands interleaving with sandbox teardown. A command issued while a sandbox was stopping could run against a half-stopped environment, and one issued while it was destroying could run at all. Commands now wait for an in-flight stop to finish (then start the sandbox again) and fail fast with `SandboxNotReadyError` while it is destroying, while a sandbox's own teardown traffic (`onStop`/`onDestroy` hooks, and provider process listing during `stop()`/`destroy()`) still passes through instead of deadlocking.
