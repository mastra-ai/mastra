---
'@mastra/core': patch
---

Fixed Knowledge imports slowing down, and timing out on hosted Knowledge, when the import target already holds many pages. Creating or renaming a page used to re-check every page that links to another page with the same name, even pages that link to it by path, which the new name can't change. A site import into a target holding an earlier crawl of the same site re-checked hundreds of pages on every save. Now only pages that link by that name are re-checked.
