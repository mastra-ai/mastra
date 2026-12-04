---
'@mastra/react': patch
'@mastra/client-js': patch
'@mastra/code-sdk': patch
---

Suspended tools can now be resumed with structured data that matches their resume schema:

- `useChat` keeps `resumeSchema` on live suspended tool calls, so a form can be shown before the page is reloaded.
- `respondToToolSuspension` accepts objects, not only strings and plan decisions.
- Headless Mastra Code runs stop with an error naming the waiting tool, instead of answering it with a fixed text reply. Only `ask_user` still gets that reply.
