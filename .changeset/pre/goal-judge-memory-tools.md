---
'@mastra/core': patch
---

Fixed goals pausing without a decision when the agent uses observational memory with `retrieval`. The built-in goal judge was given the agent's `recall` tool and could spend all its steps on it. The judge no longer gets the agent's memory tools. Tools set in `goal.tools` still work.
