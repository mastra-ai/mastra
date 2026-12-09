---
'@mastra/server': patch
---

Thread metadata keys starting with `sessionPreferences` are now reserved, so the Auto-approve and smart editing settings that sessions save on their threads are not exposed as session tags. The memory thread routes and `POST /v1/conversations` ignore client-supplied values for these keys and keep the stored ones, the same way they already handle `permissionRules`. This applies when creating, re-creating, updating, and branching a thread, including when the request sends no metadata, so a thread metadata write cannot turn Auto-approve on for a session or wipe its saved settings.
