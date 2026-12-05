---
'@mastra/core': patch
---

Tools called from Code Mode now run as the agent that called Code Mode. Before, nested tools got no `agent` context, so Knowledge tools inside Code Mode failed with "no run scopes" and wrote pages without the agent as author. Nested tools now see the agent's id, thread, resource and run id. They do not get the outer call's resume state, and a nested `suspend` throws instead of suspending the Code Mode call.
