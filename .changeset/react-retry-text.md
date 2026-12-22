---
'@mastra/react': patch
---

Fixed `useChat` repeating part of a reply when a model call fails mid-stream and is retried. The failed attempt's text and reasoning are now removed when the retry starts, so the live reply matches the saved one.

Text parts now change from `state: 'streaming'` to `state: 'done'` when their step finishes, not when the run ends. UI that shows a typing cursor from a text part's `state` stops showing it between steps.
