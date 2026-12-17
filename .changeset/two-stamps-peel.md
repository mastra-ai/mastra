---
'@mastra/core': minor
---

Added `vault.recoverBindingToken()` for trusted brokers that run as multiple replicas. It returns a usable token for a binding's current session without renewing or rotating it, so replicas sharing storage no longer invalidate each other's tokens. It returns `null` once the lease has expired (call `renew()` then) and throws if the binding is revoked or its stored session fails integrity checks.

```ts
const token = await vault.recoverBindingToken({ ...bindingOptions, bindingId });
if (!token) {
  const binding = await vault.getBinding({ ...bindingOptions, bindingId });
  await binding.renew();
}
```
