---
'mastracode': patch
---

"Always allow" choices now survive restarts, and `/permissions` lists them under the thread they belong to. Run `/permissions revoke <category>` to undo one, for example `/permissions revoke execute`. Both work locally and when connected to a Factory. If turning Auto-approve off cannot be saved, Mastra Code now shows an error instead of exiting.
