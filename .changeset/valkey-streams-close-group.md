---
'@mastra/valkey-streams': patch
---

Fixed `close()` leaving a consumer group behind when Valkey was briefly unreachable.
