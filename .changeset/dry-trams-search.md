---
'@mastra/core': patch
---

Require an explicit usable key for single-page knowledge_page creates. Path creates still derive keys, and existing keyless pages remain readable and editable. A single-page create whose full reference would be longer than a `[[link]]` can reach (512 UTF-16 units) is refused before it writes, as path creates already are.
