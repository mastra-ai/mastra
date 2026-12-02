---
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
'@mastra/mysql': patch
'@mastra/mongodb': patch
---

Fixed Knowledge imports slowing down, and timing out on hosted Knowledge, when the import target already holds many pages. Creating or renaming a page used to re-check every page that links to another page with the same name, even pages that link to it by path, which the new name can't change. A site import into a target holding an earlier crawl of the same site re-checked hundreds of pages on every save. Now only pages that link by that name are re-checked, and the LibSQL, PostgreSQL, MySQL and MongoDB stores find them from their link index without reading any page body. A store without that index, such as an older remote server, reads those bodies to tell them apart only when they fit within one save's link refresh limit; past it, it re-checks them as before instead of reading every body.
