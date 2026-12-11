---
'@mastra/core': patch
---

Require an explicit usable key for single-page knowledge_page creates. Path creates still derive keys, and existing keyless pages remain readable and editable. Agent creates whose full reference a `[[link]]` can't hold are refused before they write: references over 512 UTF-16 units, and keys containing `]`, a pair of backticks, or leading or trailing space. A first write refused for its own arguments no longer creates the scope or its template pages.
