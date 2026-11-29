---
'@mastra/core': patch
---

Fixed output processors that saw only part of the agent's reply. Replies with reasoning, tool calls or several steps reached `processOutputResult` cut into two messages, and one of them had an id that was never saved. As a result, checks like `ModerationProcessor` and `PIIDetector` with `lastMessageOnly: true` only looked at the last step, so text from earlier steps could skip result-phase moderation or redaction. Processors now get the whole reply as one message under its saved id, as documented. The reply is still separated by iteration after a feedback continuation (`onIterationComplete` returning `{ continue: true }`), matching durable agents.
