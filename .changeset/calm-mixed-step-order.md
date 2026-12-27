---
'@mastra/memory': patch
---

Fixed conversation history order when a user message arrives while the agent is still responding. After reloading the thread, the assistant's reply now stays before the later user message instead of being moved after it. Fixes [#33020](https://github.com/mastra-ai/mastra/issues/33020).
