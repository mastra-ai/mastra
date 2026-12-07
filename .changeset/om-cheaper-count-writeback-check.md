---
'@mastra/memory': patch
---

Observational Memory spends less CPU saving token counts for stored history on large threads. It now compares each stored part with the counted part field by field instead of serializing both to JSON. The comparison also ignores object key order, so a store that reorders keys (such as Postgres `jsonb`) still gets its counts saved.

Saving counts also stays fast when a message holds thousands of parts with identical text. Before, every part with the same text shared one list that was copied each time a count was added and shifted each time one was used, so 20,000 identical parts took about 760–840 ms; now they take about 23 ms.
