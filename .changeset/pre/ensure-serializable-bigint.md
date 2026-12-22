---
'@mastra/core': patch
---

Fixed a tool returning a bare `bigint` leaving an unserializable result. A top-level `bigint` is now converted to a string, the same as nested ones.
