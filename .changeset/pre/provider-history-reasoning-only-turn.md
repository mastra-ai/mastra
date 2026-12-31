---
'@mastra/core': patch
---

Fixed Gemini and Vertex requests failing with "must include at least one parts field" after switching a chat from an OpenAI model. When `ProviderHistoryCompat` strips a foreign hosted tool call (such as OpenAI's `web_search`) from a step that otherwise only held reasoning, it now drops that step instead of leaving a reasoning-only turn.
