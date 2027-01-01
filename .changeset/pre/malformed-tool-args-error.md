---
'@mastra/core': patch
---

Fixed how agents handle tool calls whose arguments are not valid JSON.

- The error the model gets now says why the arguments could not be read (cut off, or invalid at a given position), that the tool was not run, and that `{}` in the history is a placeholder. It never quotes the arguments, since they can hold secrets.
- A tool call whose streamed arguments were cut off, with no final call from the provider, no longer runs the tool with empty arguments. It is now reported as a `tool-error`.
