---
'@mastra/playground-ui': minor
---

Added factory renaming support to `ManageFactorySection`.

Hosts can pass an optional `rename` control on `SettingsManagedFactory` to render a "Factory name" row under the "General" settings subsection.

```tsx
const factory: SettingsManagedFactory = {
  status: 'success',
  name: 'Platform Core',
  rename: {
    onRename: async name => {
      await renameFactory(name);
    },
    pending: isRenaming,
    error: renameError,
  },
};
```
