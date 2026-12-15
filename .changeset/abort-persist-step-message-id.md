---
'@mastra/core': patch
---

Aborting a streamed reply now saves its partial text under the message id the stream announced. Before, the saved message had a new id, so clients holding the streamed id couldn't match it. When a step had already called a tool, the text was also saved apart from that tool call. Fixes #32036.
