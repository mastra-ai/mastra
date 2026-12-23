---
'@mastra/server': patch
---

Fixed the Vault route being added to every server. `POST /vault/requests/submit` is now mounted, and listed in the OpenAPI document and `GET /system/api-schema`, only when `vault` is set on `Mastra`. The route still requires a signed-in user.
