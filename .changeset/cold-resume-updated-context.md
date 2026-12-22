---
'@mastra/core': patch
---

Fixed durable agents resuming in a new process with a partial request context: a tool approved after the resume read the value the run started with instead of the value an earlier tool had set. The run's start values are still used to rebuild the agent, but keys you did not pass now take the values saved when the run suspended. Values you pass still win.
