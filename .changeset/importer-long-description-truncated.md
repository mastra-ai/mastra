---
'@mastra/core': patch
---

Fixed Knowledge imports getting stuck on an item whose description is longer than a page allows (100 tokens). Before, the whole batch failed and every later run stopped at the same item. Now the import cuts that description to fit, ends it with `…`, and saves the item with the rest of the batch. A description within the limit is saved unchanged.
