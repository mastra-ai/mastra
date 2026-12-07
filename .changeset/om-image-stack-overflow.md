---
'@mastra/memory': patch
---

Fixed "Maximum call stack size exceeded" in Observational Memory on threads with large screenshots or other big base64 tool results. Image token estimates for tool results are now reused after the message is reloaded from storage, so the image is not decoded again on every turn.
