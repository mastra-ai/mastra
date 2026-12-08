---
'@mastra/core': minor
---

Added two ways to keep Knowledge scopes apart, so one agent run can't move content between scopes that must stay separate.

**Deny a principal with `role: 'none'`.** The rule hides the scope from any run that holds the principal, even when another rule, `self` included, grants it. The scope drops out of reads, search, links, counts and pins, and a write into it fails the same way as a write into a missing scope.

```ts
'team:$orgId:$teamId': {
  access: [
    { principal: 'self', role: 'owner' },
    { principal: 'org:$orgId', role: 'editor' },
    { principal: 'audience:$orgId:public', role: 'none' },
  ],
}
```

**Refuse a run that holds two of a kind with `exclusive`.** A run that reaches two scopes of one exclusive group throws `KnowledgeExclusiveScopeError` before it reads anything.

```ts
'client:$orgId:$clientId': {
  access: [{ principal: 'self', role: 'editor' }],
  exclusive: true,
}
```

Built-in `resource:$resourceId` and agent identity scopes (`agent:$agentId`, its `org` and `user` forms, and persona `user` forms) are now exclusive, so one run reaches one resource and one agent ID. Override a declaration with `exclusive: undefined` to opt out. `explainAccess()` returns the `none` rules that hide a scope as `denials`, with reason `'denied'`, and the new `scopeDenials()` lists a scope's `none` rules for browsing UIs.
