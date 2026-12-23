---
'@mastra/pg': patch
---

Fixed the key order of tool call arguments in saved workflow runs. Postgres `jsonb` reorders object keys, so a run resumed after an approval or a restart loaded its tool calls with different argument order than the model wrote. The adapter now saves the key order with each tool call and restores it when the run loads, for both storage versions. No migration is needed, and runs saved by earlier versions still load.
