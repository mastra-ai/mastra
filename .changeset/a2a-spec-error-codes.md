---
'@mastra/server': patch
---

Fixed A2A JSON-RPC error codes to match the spec. Sending a message to or subscribing to a finished task now returns `-32004` (unsupported operation); subscribing previously returned a stream. Reading an unknown push notification config id returns `-32001` (not found) instead of `-32602`, and deleting an already-deleted config on an existing task now succeeds instead of erroring, and asking for an extended agent card returns `-32004`, since Mastra agent cards don't declare one.
