---
'@mastra/core': patch
---

Clarified the `knowledge_list` and `knowledge_pin` tool descriptions. `knowledge_list` now explains that an entry's `children` count includes readable child pages and child scopes. Entries past the last listed level are not in the result: list again from the entry's ref, or raise `depth`. This is separate from `more`, which means the result stopped early. `knowledge_pin` now explains that each turn a run gets the pins for the scopes it holds on that turn, and no option picks pins for one turn or call.
