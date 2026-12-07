---
'@mastra/factory': patch
---

Allow explicit reentry into a working phase already held by a multi-stage Factory card. Retrying keeps only the retried phase.

```ts
await factory.transitionWorkItem(item.id, {
  board,
  stage: 'execute',
  expectedRevision: item.revision,
  requestId: crypto.randomUUID(),
  cause: 'card_action',
  reenter: true,
});
```
