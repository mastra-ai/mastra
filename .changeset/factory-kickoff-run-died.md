---
'@mastra/factory': minor
---

Added `dispatcher.kickoffRunDied()` so hosts that start phase runs through `executePhaseKickoff` can restart a phase whose run died after it started. The pending start is queued again with the dispatcher's usual backoff and attempt count. Once attempts run out, the result says the failure is final so the host can flag the card. A revoked binding (the card moved on) is never restarted.
