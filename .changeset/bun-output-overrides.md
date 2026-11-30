---
'@mastra/deployer': patch
---

Fixed `mastra build` dropping the project's Bun `overrides` (or `resolutions`) from the install in `.mastra/output`, so pinned transitive versions such as a patched `uuid` are no longer replaced with unpinned ones. Packed workspace packages still install from their tarballs.
