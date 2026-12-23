---
'@mastra/platform': minor
---

`PlatformKnowledge` can declare scope types in code. Pass them to the new `codeScopes` option with a name for the app, and they are stored on the Knowledge instance before the first Knowledge call, where Platform shows them as managed in code. Restarting with the same declarations changes nothing.

```typescript
const knowledge = new PlatformKnowledge({
  codeScopes: {
    app: 'support-app',
    declarations: {
      'support:$orgId': { access: [{ principal: 'self', role: 'editor' }] },
    },
  },
})
```

A scope type that already exists in Platform, or a change to one the app declared before, is refused with `KnowledgeScopeDeclarationConflictError`, and nothing is changed. To apply a change on purpose, set `codeScopes.expectedVersion` to the config version the error reports. It only changes scope types already in code, so add new ones in an earlier deploy. Scope types created in Platform are never taken over, and none are deleted. A scope type that no app declares any more is shown as no longer in code and can be edited in Platform. To remove an app's last scope type, pass an empty `declarations` object. This releases every scope type the app declared, so admins can edit or delete them. Leaving `codeScopes` out changes nothing. A token without permission to declare scopes gets `KnowledgeScopeDeclarationForbiddenError`, and a service that can't store declared scopes, or can't take an empty set, gets `KnowledgeScopeDeclarationUnsupportedError`. Until the declarations are accepted, Knowledge calls fail with that error instead of running without them.
