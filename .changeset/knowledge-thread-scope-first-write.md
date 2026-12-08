---
'@mastra/core': patch
---

Knowledge Memory thread and resource scopes are now created by their first write instead of by every write run. A write run used to create every scope it held when it started, so threads and users that never wrote Knowledge left empty scopes behind. Now a held scope that doesn't exist yet waits for the first write into it when its declaration, and any concrete-address declaration of it, set nothing besides `access`, `belongsTo` and `pinnedContextPriority`, and `access` grants `self` the `owner` role. `knowledgeMemoryScopes()` declares `thread:$threadId` and `resource:$resourceId` that way; a thread's first write creates its resource, then the thread under it. Scopes with `children`, `pages`, `mint`, `pinnedContext`, a `description` or `displayLabel`, or a `self` role below `owner`, such as the default tenant, are still created when a write run starts. Custom declarations matching this rule defer too. No configuration changes are needed.
