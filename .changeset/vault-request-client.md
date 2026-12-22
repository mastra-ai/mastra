---
'@mastra/client-js': minor
'@mastra/react': minor
---

Added `submitVaultRequest()` and the `useSubmitVaultRequest()` hook for answering an agent's credential request from your own UI. The `ticket` comes from the suspended `request_credential` tool call.

```ts
await client.submitVaultRequest({ ticket, values: { token: 'my-api-key' } });
```
