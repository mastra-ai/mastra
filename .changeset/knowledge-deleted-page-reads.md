---
'@mastra/core': patch
---

Knowledge explorer reads no longer return deleted pages. Reading a deleted or merged-away page by id or ref (`readKnowledgePage`), walking its graph, listing its links or listing its children now answers as for a page that doesn't exist, instead of returning its body and deletion stamps.
