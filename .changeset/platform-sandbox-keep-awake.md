---
'@mastra/platform-workspace': patch
---

Fixed long commands being cut off when a Platform sandbox went to sleep. A command or background process whose `timeout` runs past the sandbox's idle timeout now keeps the sandbox running until that limit, plus one idle timeout. Commands without a `timeout`, like dev servers, still let the sandbox sleep when idle.
