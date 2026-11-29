---
'@mastra/core': patch
---

Output result processors now receive the whole response as one message under its stored id. Previously, replies with reasoning, tool calls or several steps reached `processOutputResult` cut into two messages, one with an id that was never saved. Checks using `lastMessageOnly` (moderation, PII, prompt injection, system prompt scrubbing, language detection) then skipped text from earlier steps. The response is now separated only after a feedback continuation, as durable agents already did.
