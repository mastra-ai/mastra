---
'@mastra/gcs': patch
'@mastra/s3': patch
'@mastra/azure': patch
'@mastra/files-sdk': patch
---

Fixed `moveFile` losing files on object storage. Moving a file onto itself now throws `FileExistsError` instead of deleting it, and moving a file such as `a` no longer deletes other files stored under `a/`.
