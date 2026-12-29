---
'@mastra/sentry': patch
---

Fixed the agent span in Sentry showing the requested model as `gen_ai.response.model`. It now shows the model that answered, the same as the chat span.
