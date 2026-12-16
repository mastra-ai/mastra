---
'@mastra/core': patch
---

`knowledge_list` entries now include `links: { in, out }`: how many other pages the agent can read link to the entry, and how many it links to, through bodies or visible notes. A page counts once however often it links, and pages the agent can't read never count. The field is left out when both counts are 0 or the store can't count links, and a failed count never fails the listing. Pinned listings are unchanged.

For example, a `knowledge_list` entry for a page that two readable pages link to, and that links to one page:

```json
{ "ref": "docs:acme#guides/deploy", "name": "Deploy", "depth": 1, "children": 0, "links": { "in": 2, "out": 1 } }
```
