---
'@mastra/core': patch
---

Knowledge page links written by agents now resolve when they use a page key. When an agent writes `[[observational-memory]]` and no page has that name, `knowledge_page` looks for a nearby page with that key and rewrites the link to its full ref, for example `[[docs:acme#concepts/observational-memory]]`. Links that still point at no page, or at several equally near pages, are returned in `unresolvedLinks` so the agent can fix them in the same run. A range edit rewrites only links in the text it brings; links elsewhere in the body stay as written. The search spends at most 200 lookups per write; refs it could not finish are marked `incomplete`.
