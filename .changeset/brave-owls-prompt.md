---
'@mastra/code-sdk': patch
---

Fixed newer OpenAI GPT models getting no model-specific prompt. GPT models at version 5.5 and above that have no dedicated prompt (for example `gpt-5.6` or `gpt-6.x`) now use the GPT-5.5 prompt, and `:fast` selections and `mastra/` gateway IDs resolve to the same prompt as the base model.
