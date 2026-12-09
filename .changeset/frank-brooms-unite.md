---
'@mastra/valkey-streams': patch
'@mastra/redis-streams': patch
'@mastra/core': patch
---

Workers now learn when another consumer has reclaimed the event they are handling: the delivery's renew callback resolves to false once a sibling holds it. Evented durable agents use this to stop a superseded worker from streaming stale output after a takeover.
