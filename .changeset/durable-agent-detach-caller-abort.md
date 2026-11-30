---
'@mastra/core': patch
---

Durable runs now remove the listener they install on the caller's abort signal once the run settles.

`DurableAgent.stream()`, `generate()` and `recover()` forward the caller's `abortSignal` onto the run's internal controller by adding one `abort` listener. `recover()` dropped the detach callback it was handed, and `stream()`/`generate()` had nothing releasing it on the normal-completion or setup-error paths, so the listener outlived the run. A caller that reused one signal across turns — the idle loop composes a fresh `AbortSignal.any([segmentSignal, budgetSignal])` each turn — accumulated a listener per turn, which kept the composite signal and the session and request context behind it alive.

Every execution now detaches when it settles, including when setup fails before the run starts.

Fixes #30754.
