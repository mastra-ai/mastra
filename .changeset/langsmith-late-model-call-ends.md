---
'@mastra/langsmith': patch
---

Fixed LangSmith trajectories losing a tool result and the final answer when a model call's end reached the exporter after its generation's end, for example with an async `customSpanFormatter` or `autoBatchTracing: false`. Every model call is now an `llm` run with its own tokens, still counted once. Runs also keep their span's end time, and runs without an output no longer show `{ endTime }` as their output.
