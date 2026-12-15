---
'@mastra/core': patch
---

Fixed Knowledge guidance for pinned listings. Agents were told every pinned entry holds a page's full current body and must not be read again, so a listing pin (`pinnedContext: [{ list, depth }]`), which only shows refs and names, could be taken as the pages' contents. The guidance now describes listings as an index: the agent reads a listed page with `knowledge_read` when the request needs it, and pins that don't bear on the request need no action. Agents without read tools are told not to answer from or cite a listed page as if they had read it.
