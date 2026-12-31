---
'@mastra/core': patch
---

Editing a knowledge page with `knowledge_page` (`op: "write"` with `page`) now accepts a `scope` that names the page's own scope, by address or id, and ignores it. Models retrying a write often pass the scope along with the page; that used to fail. A different scope is still refused, and the error now names the scope the page lives in and points to `op: "move"`. `parent` and `key` are still refused on edit.
