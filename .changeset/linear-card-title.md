---
'@mastra/factory': patch
---

Fixed Factory cards keeping the old title after their Linear issue was renamed. Cards you retitled yourself keep your title.

One exception applies to cards created before this release: if you retitled one but kept its issue key at the start, such as `ENG-42: My title`, the first sync replaces your title with the Linear one.
