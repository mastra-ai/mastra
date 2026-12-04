---
'@mastra/platform-workspace': major
---

Removed the Railway backend from `PlatformSandbox`. Platform sandboxes now always run on E2B, and the provider can no longer be configured.

**Removed**

- The `sandboxProvider` option on `PlatformSandbox`, `PlatformFilesystem`, `PlatformClient`, template builds, and the `platformSandboxProvider` config schema. The `SANDBOX_PROVIDER` environment variable is ignored.
- The `SandboxProvider` type and the Railway-only exports `execViaPrivateNetwork`, `PrivateNetExecHttpError`, `InProcessSandboxAddressRegistry`, and `SandboxAddressRegistry`, along with the `webSocketFactory`, `privateNetFetch`, and `addressRegistry` options.
- The `opened` and `closeCode` fields on `SandboxExecTransportError`.

```typescript
// Before
const sandbox = new PlatformSandbox({ environmentId: 'env_abc', sandboxProvider: 'e2b' });

// After
const sandbox = new PlatformSandbox({ environmentId: 'env_abc' });
```
