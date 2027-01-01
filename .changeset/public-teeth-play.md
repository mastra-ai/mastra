---
"@mastra/core": patch
---

Fixed Knowledge imports stopping when an item has a blank title. Existing pages keep their names. New pages use the last unescaped path segment, then the key or full source ID until a title arrives.
