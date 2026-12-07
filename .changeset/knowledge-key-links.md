---
'@mastra/core': patch
---

Knowledge page links written by agents now resolve when they use a page key. When an agent writes `[[observational-memory]]` and no page has that name, `knowledge_page` looks for a nearby page with that key and rewrites the link to its full ref, for example `[[docs:acme#concepts/observational-memory]]`. Links that still point at no page, or at several equally near pages, are returned in `unresolvedLinks` so the agent can fix them in the same run. A link to a page the agent cannot read is reported the same way as a link to no page. When an agent creates or renames a page, links to that page itself (by its full ref, or by its new name when no other page in the scope has it) are left as written and not reported. A match under a key holding `]` or a backtick is listed, not rewritten, since the rewritten link would not be read back. A range edit rewrites only links in the text it brings; links elsewhere in the body stay as written. The search spends at most 200 lookups per write; refs it could not finish are marked `incomplete`.

Knowledge link indexing now treats a code fence closed by a longer fence (for example `~~~` closed by `~~~~`) as closed, so links written after it are indexed; before, the rest of the body was read as code.
