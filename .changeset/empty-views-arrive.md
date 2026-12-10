---
'@mastra/code-sdk': minor
---

A host can now let the SDK reuse the tenant its credential resolver returned. Pass the new `policyInputs` option to `setCredentialStoreProvider`: a function that returns every request context value your resolver decides from. Preparing credentials again on the same request context within 15 seconds then reuses the resolved policy while those values, the signed-in user and organization, and the session, resource and thread are unchanged. Values your resolver reads from outside the request context, such as a database row, are not checked, so a change to them takes effect within 15 seconds. Each model call still checks the policy on its own copy of the context. When a policy is reused, the credential store's `reload()` is called so it can refresh stale cached credentials.

```ts
setCredentialStoreProvider(provider, resolveTenant, {
  policyInputs: requestContext => [requestContext.get('plan')],
});
```

Without `policyInputs`, your resolver is called on every preparation, as before.

The SDK's model, memory and goal-judge resolvers now read the credential policy their own preparation resolved, even when another preparation of the same request context starts before they read it. Before, such a resolver could find no tenant and fail closed although its own preparation had succeeded.
