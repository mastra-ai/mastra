---
'@mastra/valkey-streams': patch
---

Fixed `close()` leaving a consumer group behind when Valkey was briefly unreachable. It now waits up to about 2.5 seconds for the connection to return before it gives up on the cleanup, also with a longer `requestTimeout` or a `subscribe()` that's still connecting.
