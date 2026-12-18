---
'@mastra/platform': patch
---

`PlatformKnowledge` can declare scope types in code. Pass them to the new `scopes` option and they are stored on the Knowledge instance before the first Knowledge call, where Platform shows them as managed in code. Restarting with the same declarations changes nothing.

```typescript
const knowledge = new PlatformKnowledge({
  scopes: {
    'support:$orgId': { access: [{ principal: 'self', role: 'editor' }] },
  },
})
```

A scope type that already exists in Platform, or a change to one the app declared before, is refused with `KnowledgeScopeDeclarationConflictError`, and nothing is changed. To apply a change on purpose, set `updateScopes: { expectedVersion }` to the config version the error reports. Scope types are never taken over or deleted. A token without permission to declare scopes gets `KnowledgeScopeDeclarationForbiddenError`, and a service that can't store declared scopes gets `KnowledgeScopeDeclarationUnsupportedError`. Until the declarations are accepted, Knowledge calls fail with that error instead of running without them.
