---
'@mastra/valkey-streams': patch
---

Fixed `unsubscribe()` waiting for a `subscribe()` that is still connecting. It now cancels that `subscribe()` and returns at once, also when Valkey is unreachable.
