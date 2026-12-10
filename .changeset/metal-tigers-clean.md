---
'@mastra/core': patch
---

Durable agents no longer rebuild a run's tools once per tool call when several tool calls of one model step reach a server that has not run any step of the run yet. Those calls now share one rebuild of the agent's tools, memory, workspace and processors, and the model step that follows on that server reuses those tools instead of building them again. The same applies to the tool calls of a resumed run that reach a server already holding the run. A failed rebuild is not reused: the next step that needs one builds again. Aborting the run now stops tool calls that are still waiting for that rebuild, and their tools no longer run.
