---
'@mastra/otel-bridge': patch
---

Fixed spans created under a Mastra span the bridge did not start in this process (rebuilt from a snapshot, or already ended) starting a new OpenTelemetry trace. They now continue the parent trace under a remote span context, the way a resumed workflow run already did.
