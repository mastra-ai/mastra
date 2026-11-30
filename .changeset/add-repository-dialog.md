---
'@mastra/playground-ui': minor
---

Replaced `AddRepositoryDrawerContent` with `AddRepositoryDialog`, which picks a repository in a centered dialog and becomes a bottom sheet on phones. Pass `open` and `onOpenChange` instead of wrapping it in a `Drawer`.

The dialog can also narrow the list to one account from the search field (`accounts`, `accountKey`, `onAccountKeyChange`) and connect another account (`onConnectAccount`).

```tsx
<AddRepositoryDialog
  open={adding}
  onOpenChange={setAdding}
  repositories={options}
  accounts={[{ key: '1', name: 'acme' }, { key: '2', name: 'acme-labs' }]}
  accountKey={accountKey}
  onAccountKeyChange={setAccountKey}
  onConnectAccount={installGitHubApp}
  …
/>
```
