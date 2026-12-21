---
'@mastra/platform-workspace': patch
---

`PlatformSandbox.start()` now waits while a required sandbox template is still building, instead of failing after a few seconds. If the proxy replies with `sandbox_template_building` (503), `start()` checks again after the delay in `Retry-After` and keeps trying for up to 15 minutes. It sends no new request once that limit is reached. You can change that limit with the new `templateBuildTimeoutMs` option (set it to `0` to fail right away):

```ts
const sandbox = new PlatformSandbox({
  accessToken,
  projectId,
  environmentId,
  templateBuildTimeoutMs: 5 * 60_000,
});
```

If the build has failed (`sandbox_template_failed`), `start()` throws right away instead of retrying.

`PlatformApiError` also has a new `retryAfterMs` property, filled in from the response's `Retry-After` header.
