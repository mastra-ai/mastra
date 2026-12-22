---
'@mastra/core': patch
---

Fixed agents dropping a tool call when the model reuses a tool-call id from an earlier step of the same run. Some OpenAI-compatible gateways restart numbering on every response (`call_0`, `call_0`, ...); the second call vanished from the next prompt and its result was paired with the first call, so the model could repeat the call until `maxSteps`. A reused id now gets a fresh one, so each call keeps its own result in the stream, in memory and in the next prompt. Fixes [#31609](https://github.com/mastra-ai/mastra/issues/31609).
