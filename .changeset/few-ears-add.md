---
'@mastra/core': patch
---

Fixed agents on the evented engine losing their non-identity scopes, such as `org:<id>`, when a model step runs on a worker. The knowledge-scopes snapshot left those scopes out and pinned Knowledge pages for them were not delivered. Workers now restore scopes from the run's verified grant, not from the step's request context. Scope replacements or deletions made in a model-step input processor or in tool code clear those scopes for later steps. In the same process, a tool's scope removal also applies to later sequential tool calls within the same model step. Tool calls on a separate worker still use the grant captured for that model step until the tool results are collected. On workers that rebuild the request context, scope removals made by a `processToolResult` output processor are not persisted in the grant, so later steps may still receive those scopes.

Fixed scopes written by an input processor while a durable run was prepared being saved with the run. Tools on a worker, and resumed or recovered runs, treated them as granted. The run now saves only the scopes Core granted it.

**Upgrade note:** Durable runs suspended before this release do not have a verified grant. On cold resume, they run without non-identity scopes such as `org:<id>`. Passing those scopes to `agent.resume()` rejects with `AGENT_SCOPES_CONFLICT`; start a new run if it needs those scopes. Runs recovered after a crash also continue without those scopes. The run's thread and resource scopes are unaffected.
