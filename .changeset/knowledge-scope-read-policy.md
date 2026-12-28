---
'@mastra/core': minor
---

Agents can set `knowledge: { source, onScopeReadError: "continue" }` to answer without Knowledge when a scope read fails at startup. The agent logs the failure and tells the model that Knowledge is unavailable. The default still stops the run.
