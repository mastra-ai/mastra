---
'@mastra/core': patch
---

Fixed durable agents resuming in a new process with a partial request context: a tool approved after the resume read the value the run started with instead of the value an earlier tool had set. Keys you did not pass now take the values saved when the run suspended, both for rebuilding the agent and for the resumed tools. Values you pass still win.
