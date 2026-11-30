---
'@mastra/playground-ui': minor
---

Added `filterBySearch`, and made the search boxes and lists in Playground UI match the same way as the command search, through `rankBySearch` and `filterBySearch`.

```tsx
import { filterBySearch, rankBySearch } from '@mastra/playground-ui/lib/search';

// A search box or picker: best match first (`ship` lists Shipyard before Mothership).
const results = rankBySearch(projects, query, project => project.name, project => [project.slug]);

// A list the user sorts: same matching, sorted order kept.
const rows = filterBySearch(workflows, query, workflow => workflow.name, workflow => [workflow.description]);
```

Typed words can come in any order, case and accents are ignored, and words that match only a description or id still find the item, after the items whose name matches.

The workflows, datasets, experiments and prompts lists, the prompt-block, tool and provider pickers, the board filter search and the property filter options now use this matching. A search such as `weather agent` now also finds "Agent for weather"; pickers list the best match first.
