---
'@mastra/factory': minor
---

Hosts that start phase runs through `executePhaseKickoff` now keep the kickoff open as `running` until they report the run's end with `dispatcher.hostedRunEnded({ orgId, factoryProjectId, bindingId, attempt, result })`. A failed run is started again with the dispatcher's usual backoff and attempt count, and `executePhaseKickoff` receives `resume: true` so the host can continue the earlier attempt's work instead of starting over. Late reports from an earlier attempt are ignored, a revoked binding is never restarted, and the deadline sweep leaves a card alone while its hosted kickoff is still running or waiting to retry.
