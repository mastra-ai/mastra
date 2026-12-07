---
'@mastra/memory': patch
---

Fixed lost agent turns when `observationalMemory` is turned on only in a call's `memory.options` and not on the `Memory` instance. Observational memory only runs when the instance configures it, so such a call now saves the turn through normal message history and logs a warning once per `Memory` instance that the per-call setting was ignored. Per-call opt-outs work as before.

Before, the regular agent saved nothing for the turn and durable agents saved only the user message. Durable agents also need the matching `@mastra/core` release: an older `@mastra/core` still treats the call as an observational-memory run, so the turn skips the normal finalize step. For example, a failing output processor fails the completed turn instead of being logged.
