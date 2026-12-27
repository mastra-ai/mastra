---
'@mastra/core': patch
---

Prevent a resumed run from duplicating a tool call when it reloads a newer stored message at an observation boundary. When a running response continues past that boundary, keep only the new text and tool calls in the new message.
