---
'@mastra/core': patch
---

Fixed the thinking level being stuck on "Off" for Snowflake Cortex models. GPT and Claude models on Cortex that support reasoning now offer low, medium and high, and the chosen level is sent with each request.

Factory web chat also no longer sends a thinking level above what the provider accepts. For example, "Extra high" is sent as high on Cortex and Groq.
