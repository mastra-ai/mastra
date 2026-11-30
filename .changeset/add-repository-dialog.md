---
'@mastra/playground-ui': minor
---

Replaced `AddRepositoryDrawerContent` with `AddRepositoryDialog`, which picks a repository in a centered dialog and becomes a bottom sheet on phones. Pass `open` and `onOpenChange` instead of wrapping it in a `Drawer`. `defaultBranch` on a repository option is now `string | undefined`; convert a `null` from your API with `?? undefined`.

Put `RepositoryAccountMenu` in `searchAction` to narrow the list to one account, and a button in `footerAction` to connect another account.

```tsx
<AddRepositoryDialog
  open={adding}
  onOpenChange={setAdding}
  repositories={options}
  searchAction={
    accounts.length > 1 && (
      <RepositoryAccountMenu accounts={accounts} accountKey={accountKey} onAccountKeyChange={setAccountKey} />
    )
  }
  footerAction={<Button onClick={installGitHubApp}>Connect account</Button>}
  …
/>
```
