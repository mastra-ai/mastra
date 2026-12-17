---
'@mastra/platform': patch
---

Fixed `knowledge_page` writes through `PlatformKnowledge` failing with "does not expose getPage" when a page linked to something that doesn't exist yet, had a key, or was created at a nested path. A link to a keyed page that is written before that page exists now resolves once the page is created. Fixes [#33654](https://github.com/mastra-ai/mastra/issues/33654).
