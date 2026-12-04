---
'@mastra/react': minor
---

Added `useRemoveProviderAccount` to sign out one subscription of a provider and keep its other ones, and `useRenameProviderAccount` to name one. `useStartProviderOAuth` now accepts `addAccount: true` to sign in one more subscription, or `accountId` to sign in again to one that is already connected.

```tsx
const startSignIn = useStartProviderOAuth();
const removeAccount = useRemoveProviderAccount();

startSignIn.mutate({ provider: 'anthropic', addAccount: true });
removeAccount.mutate({ provider: 'anthropic', accountId: account.id });
```
