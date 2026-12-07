---
'@mastra/core': minor
---

Added `MastraGateway.fetchCredits()`, which reads whether a Mastra Gateway key can still run models. It returns `{ outOfCredits, remainingUsd, byok, topUpUrl }`, where `topUpUrl` is the add-credits page for the key's organization, or `undefined` when the key can't be checked.

```ts
const credits = await new MastraGateway({ apiKey }).fetchCredits();
if (credits?.outOfCredits) console.log(`Add Mastra Gateway credits: ${credits.topUpUrl}`);
```
