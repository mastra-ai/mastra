---
'@mastra/core': patch
---

`knowledge_search` finds sequence items by meaning when Knowledge has a `vector` and `embedder`. Items an agent appends or edits with `knowledge_sequence`, and items an importer flush writes, are embedded after the write commits, initially in one embed call per sequence per flush. Removed items drop their vector. Meaning hits are re-read under the run's read scope and pass the same `in`, `since`, `until`, `types` and `untyped` filters as keyword hits, so items of a hidden or deleted sequence never appear. Child-page items are found through their page's own vectors. When embedding fails, the write still succeeds with a warning and the item stays findable by keyword.

`knowledge.reembed()` also embeds the live items of each sequence page it handles, in batches of up to 100, and resumes mid-sequence after a rate limit. `embedded` gains an `items` count and `failed` can list items.

Agent item writes and importer item batches recheck storage after each vector write and repair newer edits up to three times. Importer repairs keep changed items batched. A removal found after a repair drops the vector. When the vector store can't delete vectors, importers warn and still repair the live items in the batch. Recheck failures and exhausted repairs warn without rejecting the committed write. Reconciliation is best effort, not strict freshness across processes; continuous edits can leave search ranking stale.
