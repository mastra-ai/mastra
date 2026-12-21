---
'@mastra/react': patch
---

Fixed `useChat` showing a run as idle as soon as you cancel it. With a live thread subscription, the chat now stays running and keeps streaming the run's steps until the server confirms the abort, so tool calls the run makes before the abort lands are shown instead of happening out of sight.
