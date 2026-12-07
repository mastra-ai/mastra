---
'@mastra/core': minor
---

Added `typeScopes` to Knowledge scope declarations. Each key guards a type with another scope. Today only sequence items have types: only runs that read the guard scope see items of that type, and only runs with contributor on the guard scope can append, edit or remove them. Unmapped types keep today's rules.

```ts
const knowledge = new Knowledge({
  scopes: {
    'org:$orgId': {
      access: [{ principal: 'self', role: 'editor' }],
      // Only members of the finance team see or write refund items.
      typeScopes: { refund: 'team:$orgId:finance' },
    },
    'team:$orgId:$teamId': { access: [{ principal: 'self', role: 'contributor' }] },
  },
});
```

Item types can also be marked `sensitive: true` in a property schema. A sensitive type with no guard is visible only to owners of the scope until you map it. The Knowledge scopes state signal lists item types a run can read but not write.

A guarded type stays hidden, and unwritable, for a run that reaches its guard scope only through a grant that doesn't name the guard's params (for example one rule that reads every org's teams) or only through `belongsTo`. Grant such readers access that names the org to let them see it.
