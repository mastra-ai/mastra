---
'@mastra/playground-ui': patch
---

Removed the copy button from the bottom of agent chat messages. User messages, replies and Factory transcript replies no longer show it, and a reply with nothing else in its footer no longer reserves room for one. `MessageCopyButton` is still exported for other surfaces.
