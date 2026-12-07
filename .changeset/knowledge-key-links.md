---
'@mastra/core': patch
---

Knowledge page links written by agents now resolve when they use a page key. When an agent writes `[[observational-memory]]` and no page has that name, `knowledge_page` looks for a nearby page with that key and rewrites the link to its full ref, for example `[[docs:acme#concepts/observational-memory]]`. Links that still point at no page, or at several equally near pages, are returned in `unresolvedLinks` so the agent can fix them in the same run. A link to a page the agent cannot read is reported the same way as a link to no page. When an agent creates or edits a page, a bare link to its own key is rewritten to its full ref, and a link by name is checked against the names pages will have once the write lands (so a rename that frees a name leaves the link for the page left with it). A match under a key holding `]` or a backtick, or whose full ref is longer than the 512 characters the link index keeps, is listed, not rewritten. A range edit rewrites only links in the text it brings; links elsewhere in the body stay as written. The search spends at most 200 lookups per write; refs it could not finish are marked `incomplete`.

Knowledge link indexing now treats a code fence closed by a longer fence (for example `~~~` closed by `~~~~`) as closed, so links written after it are indexed; before, the rest of the body was read as code.
