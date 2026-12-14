---
'@mastra/core': patch
---

Attach a Vault credential only to HTTPS on the default port. A hostname grant no longer authorizes another port, and the proxy rejects a host that is not a bare hostname.
