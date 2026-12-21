---
'@mastra/core': patch
---

Fixed semantic recall skipping messages that contain only a tool result. A message with no text is now embedded from its tool results (tool name plus result), so it can be recalled. Messages with text are embedded exactly as before.
