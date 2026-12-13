---
'@mastra/mongodb': patch
---

Knowledge scope placement in MongoDB no longer leaves lock documents behind. A placement that checks its parent still takes the `scope-lock:<address>` record so racing placements of the same scope serialize, but the record is deleted in the same transaction. Placements that do not check a parent take no lock at all.
