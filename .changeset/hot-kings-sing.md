---
'@mastra/client-js': minor
---

Added calls for several subscriptions of one provider to `client.getFactoryWeb()`. `startProviderOAuth` takes `addAccount: true` to sign in one more subscription, or `accountId` to sign in again to one that is already connected. `removeProviderAccount` signs out a single subscription and keeps the others. `renameProviderAccount` names one. Each provider returned by `providers()` lists its subscriptions in `accounts`, typed as the exported `ProviderAccountInfo`.

```ts
const web = client.getFactoryWeb();

await web.startProviderOAuth('anthropic', { addAccount: true });

const { providers } = await web.providers();
const accounts = providers.find(info => info.provider === 'anthropic')?.accounts ?? [];
// Removing an org subscription needs an org admin, so this picks a personal one.
const expired = accounts.find(account => account.expired && account.scope === 'user');
if (expired) await web.removeProviderAccount('anthropic', expired.id, 'user');
```
