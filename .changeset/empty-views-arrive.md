---
'@mastra/code-sdk': minor
---

A host can now let the SDK reuse the tenant its credential resolver returned. Pass the new `reusePolicy` option to `setCredentialStoreProvider`. Preparing credentials again on the same request context within 15 seconds then reuses the resolved policy while the signed-in user and organization, and the session, resource and thread are unchanged. Set it only when those are the only request context values your resolver decides from, and it reads them before its first `await`. A change to any other value, in the request context or outside it (such as a database row), is not checked: after it, your resolver is first called again by the next preparation of that context that starts 15 seconds or more after its last lookup. Each model call still checks the policy on its own copy of the context. When a policy is reused, the credential store's `reload()` is called so it can refresh stale cached credentials.

```ts
setCredentialStoreProvider(provider, resolveTenant, { reusePolicy: true });
```

Without `reusePolicy`, your resolver is called on every preparation, as before.
