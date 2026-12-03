---
'@mastra/react': patch
---

Fixed failed runs in `useChat` showing the error object as the reply's text, as JSON. The reply's text is now the failure's message, such as `Service overloaded`, and the message still has `metadata.status: 'error'`. Request details an older server sent with the error, such as the request body and headers, no longer reach the chat.

A thread whose last run failed no longer shows the failure twice when it opens or when its stream reconnects: the failure the server saved and the one it sends again are matched by their run, so two runs that failed the same way still show two failures.

`MessageFactory` now shows a saved failure's message through the `Text` renderer when the app passes no `Error` renderer and no `fallback`, so a chat that draws only text still says why the run failed. An app that draws error parts sees the failure once, through its own renderer.
