---
'@mastra/core': minor
'@mastra/pg': minor
'@mastra/libsql': minor
'@mastra/mongodb': minor
'@mastra/mysql': minor
---

Knowledge stores have two new experimental methods, so pages can be moved to another revision of their property schema. `listPagesBySchema({ schema, after, limit })` lists the pages saved with a schema in batches. `replacePageRecord({ id, expectedVersion, record, provenance, quiet })` replaces one page's record if its version still matches. With `quiet`, the page's history and last editor stay as they are.
