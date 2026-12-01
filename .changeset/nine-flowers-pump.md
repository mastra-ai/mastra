---
'@mastra/core': patch
---

Fixed structured output failing validation on regular agents when a strict OpenAI fallback model answered. Optional fields the fallback returns as `null` are now dropped, as durable agents already did.
