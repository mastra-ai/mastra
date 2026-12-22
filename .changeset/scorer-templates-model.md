---
'mastra': patch
---

Fixed `mastra scorers add` generating scorers that use `gpt-4o-mini`, which OpenAI shuts down on January 14, 2027. New scorers now use `gpt-6-luna`. Scorers you already generated are not changed, so update their `model` before that date.
