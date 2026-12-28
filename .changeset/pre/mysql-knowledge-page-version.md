---
'@mastra/mysql': patch
---

Fixed a race that let concurrent Knowledge page updates, moves or deletes overwrite a newer version. MySQL now locks the page before checking its version.
