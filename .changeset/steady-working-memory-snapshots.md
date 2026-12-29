---
'@mastra/memory': patch
---

Keep working-memory snapshots in the conversation when Observational Memory is enabled. Unchanged state no longer adds a new snapshot on every turn. Older chats show only one copy of repeated snapshots. When observation removes the snapshot from context, the next prompt includes a fresh copy.
