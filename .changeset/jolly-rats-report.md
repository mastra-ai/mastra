---
'@mastra/core': patch
---

Durable and evented agents, including Inngest agents, now reject an AI SDK v4 model in `generate()` and `stream()` before the run starts. They throw the same `AGENT_GENERATE_V1_MODEL_NOT_SUPPORTED` or `AGENT_STREAM_V1_MODEL_NOT_SUPPORTED` error regular agents throw, which points to `generateLegacy()` or `streamLegacy()`. Before, the run started and failed inside the model step with a generic "Unsupported model version" error, and `stream()` returned an output before it failed.
