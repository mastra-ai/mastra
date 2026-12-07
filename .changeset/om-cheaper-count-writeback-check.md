---
'@mastra/memory': patch
---

Observational Memory spends less CPU saving token counts for stored history on large threads. It now compares each stored part with the counted part field by field instead of serializing both to JSON. The comparison also ignores object key order, so a store that reorders keys (such as Postgres `jsonb`) still gets its counts saved.

Saving counts also stays fast when a message holds thousands of parts with text of the same length. Before, each stored part could be checked against every counted part, so 20,000 such parts took about 19 seconds; now it takes about 8 ms.
