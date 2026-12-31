---
'@mastra/platform': patch
---

`PlatformKnowledge` now sends page properties in the existing create, update and move requests. Page lookups return the properties and schema binding in one request. Date-shaped JSON in properties stays unchanged.
