---
'@mastra/core': minor
---

Added `disableUserNamespaces` to `LocalSandbox` native sandbox options. With `isolation: 'bwrap'`, it adds `--unshare-user --disable-userns` so sandboxed commands can't create their own user namespaces. Requires bubblewrap 0.8.0 or later.

```ts
new LocalSandbox({ isolation: 'bwrap', nativeSandbox: { disableUserNamespaces: true } });
```
