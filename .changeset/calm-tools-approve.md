---
'@mastra/core': minor
'@mastra/code-sdk': patch
---

Changed AgentController tool approval defaults so ordinary tools run without pausing, while tools that declare `requireApproval` or whose `needsApprovalFn` returns `true` require approval. Explicit Session tool and category policies can still allow, require approval, or deny calls, and Session grants can allow matching calls.

Mastra Code now seeds its existing category defaults into new and restored thread state, so read tools run by default while edit, execute, and MCP tools continue to require approval. Explicit category and tool overrides are preserved.

Integrations that relied on AgentController asking for approval for every unconfigured tool must now configure `ask` policies for the relevant tools or categories.
