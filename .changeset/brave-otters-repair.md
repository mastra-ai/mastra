---
'@mastra/core': patch
---

Fixed threads that recorded a blocked tool call before @mastra/core 1.81.0 failing every later run with `Missing required parameter: 'input[N].output'`. Stored tool results without a valid model output are now repaired when the prompt is built, so those threads keep working ([#33027](https://github.com/mastra-ai/mastra/issues/33027)).
