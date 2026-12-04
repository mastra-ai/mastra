---
'@mastra/core': patch
---

`knowledge_search` finds sequence items by meaning when Knowledge has a `vector` and `embedder`. Items an agent appends or edits with `knowledge_sequence`, and items an importer flush writes, are embedded after the write commits, in provider-sized batches per sequence per flush. Removed items drop their vector. Meaning hits are re-read under the run's read scope and pass the same `in`, `since`, `until`, `types` and `untyped` filters as keyword hits, so items of a hidden or deleted sequence never appear. Child-page items are found through their page's own vectors. When embedding fails, the write still succeeds with a warning and the item stays findable by keyword. Meaning matches can remain missing or stale until a later successful rewrite or re-embedding. When keyword and meaning reads return different versions, search returns the newer item record.

For example, an agent can find a support ticket that says "Customer wants money back" with a paraphrase:

```json
{ "query": "reimbursement request", "in": "support:acme#tickets", "types": ["ticket"] }
```

The `types` filter now takes 1 to 20 item type keys in the tool input schema, so a malformed key is refused before the search runs.

`knowledge.reembed()` also embeds the live items of each sequence page it handles, in batches of up to 100, and resumes mid-sequence after a rate limit. `embedded` gains an `items` count and `failed` can list items.

Agent item writes and importer item batches recheck storage after each vector write and repair newer edits up to three times. Importer repairs keep changed items batched and recheck the published prefix even if a later embedding batch fails. A removal found after a repair drops the vector. When the vector store can't delete vectors, importers warn and still repair the live items in the batch. Recheck failures and exhausted repairs warn without rejecting the committed write. Reconciliation is best effort, not strict freshness across processes; continuous edits can leave search ranking stale.
