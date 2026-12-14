---
'@mastra/core': patch
---

Fixed `openai/gpt-5`, `openai/gpt-5-mini`, `openai/gpt-5-nano`, `openai/gpt-5-pro`, `openai/o3` and `openai/o3-pro` falling back to prompt-injected JSON for structured output, and losing image attachment support, after they disappeared from the bundled model registry. These models use native structured output again.
