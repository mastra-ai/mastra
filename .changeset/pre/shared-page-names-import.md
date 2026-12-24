---
'@mastra/core': patch
---

Fixed knowledge imports that slowed down or timed out when a page's name was already used by more than 99 pages, such as "Untitled". Saves with such a page are now batched like any other. Previously each page in the save was written one at a time. A save that adds 100 or more pages with one name is still written one page at a time.
