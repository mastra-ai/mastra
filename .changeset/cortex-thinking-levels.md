---
'@mastra/core': patch
---

Fixed the thinking level being stuck on "Off" for Snowflake Cortex models. GPT and Claude models on Cortex that support reasoning now offer low, medium and high, and the chosen level is sent with each request.
