---
'@mastra/core': minor
---

Added `itemTypeAccess` to Knowledge scope declarations: access rules per sequence item type, in the same shape as the scope's `access`. Use it when everyone should read an item type but only one team should write it, or when a type should be sealed to a few principals.

```ts
const knowledge = new Knowledge({
  scopes: {
    'org:$orgId': {
      access: [{ principal: 'self', role: 'contributor' }],
      itemTypeAccess: {
        // Everyone in the org reads refunds; only finance writes them.
        refund: {
          access: [
            { principal: 'self', role: 'viewer' },
            { principal: 'team:$orgId:finance', role: 'contributor' },
          ],
        },
        // Only admins see or write admin notes.
        admin_note: { inheritAccess: false, access: [{ principal: 'team:$orgId:admins', role: 'contributor' }] },
      },
    },
    'team:$orgId:$teamId': { access: [{ principal: 'self', role: 'contributor' }] },
  },
});
```

A type starts from the scope's rules, and a type rule replaces the scope's rule for the principal it names. `inheritAccess: false` starts the type empty. A type rule can raise a role for that type's items only, but reading or writing any item still needs read on the sequence page's scope. Types not listed keep the scope's rules. Items of a type a run has no role on are left out of lists, search, counts and item links, and a direct read of one returns not found.

Item types can also be marked `sensitive: true` in a property schema. A sensitive type no scope lists is visible only to owners of the scope. The Knowledge scopes state signal shows item types a run reads but can't write, and types it can write on a scope it only reads.
