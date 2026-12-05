---
'@mastra/server': patch
---

Fixed approving or declining a tool call on a durable agent run that already finished. The server now returns 404 "Durable run not found or no longer suspended" instead of a misleading 403 "Access denied: durable run belongs to a different resource". A genuine resource mismatch on a suspended run still returns 403.
