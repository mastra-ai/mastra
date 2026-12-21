---
'@mastra/libsql': patch
'@mastra/auth-better-auth': patch
---

Dependency maintenance: the libSQL client now installs `js-base64` 3.9.11. There are no API changes; well-formed base64 decodes as before, and malformed base64 now raises an error instead of being decoded with the invalid characters dropped.
