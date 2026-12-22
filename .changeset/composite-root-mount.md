---
'@mastra/core': patch
---

Fixed `CompositeFilesystem` not finding any files through a filesystem mounted at `/`. A root mount now serves every path that no other mount claims, and listing a directory shows its files together with any mounts below it.
