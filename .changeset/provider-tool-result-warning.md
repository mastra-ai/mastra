---
'@mastra/core': patch
---

Fixed a spurious "no matching tool call found" warning logged for provider-executed tool results (such as OpenAI web search) that arrive in the same stream as their tool call, including when the result arrives before the call.
