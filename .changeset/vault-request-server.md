---
'@mastra/server': minor
'mastra': patch
---

Added `POST /vault/requests/submit`, which saves the credential a user enters when an agent asks for one. Only the signed-in user who was asked can answer, and the response returns the grant ID and hosts, never the values.
