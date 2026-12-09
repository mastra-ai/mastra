---
'@mastra/server': minor
'@mastra/client-js': minor
---

`GET /api/agents/providers` now includes the Mastra Gateway's credits on the `mastra` provider (`credits: { outOfCredits, topUpUrl }`), so clients can warn before a run fails for lack of credits and link the add-credits page for the key's organization.

```ts
const { providers } = await mastraClient.listAgentsModelProviders();
const gateway = providers.find(provider => provider.id === 'mastra');
// `credits` is absent when the server has no Gateway key or the gateway can't say.
if (gateway?.credits?.outOfCredits) showAddCreditsNotice(gateway.credits.topUpUrl);
```
