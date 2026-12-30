---
'@mastra/core': patch
---

Fixed `LocalFilesystem.moveFile` deleting files when moving a directory with `{ recursive: true, overwrite: false }`. If the destination already exists, it now throws `FileExistsError` and leaves both directories unchanged. Previously it merged the directories and deleted any source file whose name was already taken.
