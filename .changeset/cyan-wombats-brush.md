---
"@mastra/platform": patch
---

Fixed datasets storage failing on large projects. Reading every row (`perPage: false` lists and `getItemsByVersion`) now fetches 500 rows per request, so running and comparing experiments works on large datasets. `batchDeleteItems` now deletes in chunks of 500 items, like `batchInsertItems`: each chunk creates one dataset version, and the error says how many items were deleted if a later chunk fails.
