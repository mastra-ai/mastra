---
'@mastra/core': patch
---

Fixed thinking levels being ignored for Snowflake Cortex models. OpenAI models on Cortex now offer low, medium, and high thinking and send the chosen reasoning effort to Cortex. Claude models on Cortex still offer only off, and no reasoning effort is sent for them.
