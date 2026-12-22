---
'@mastra/core': patch
---

Fixed hosted `tool_search` calls from providers other than OpenAI being removed from the next prompt. Gemini's hosted tool search now stays in the conversation history, so stateless follow-up requests no longer lose the context they need.
