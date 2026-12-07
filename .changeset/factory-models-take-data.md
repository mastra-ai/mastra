---
'@mastra/playground-ui': minor
'@mastra/react': minor
---

The Factory model components no longer fetch data, and none of them takes a loading, pending or error prop. Your app loads the providers, custom endpoints, gateway credits and model packs and passes them in. The component that calls the data hook picks what shows: the part's `.Skeleton` while it loads, its `.Error` when it failed, then the part with the data. Writes (sign in, save or remove a key, connect Mastra Gateway, save a custom endpoint, save model packs, change the routing) are callbacks that return a promise: the component shows its own pending and failure state.

**Providers**

- `ProviderList` takes `providers`, `access` and `actions`. `useProviderList()` from `@mastra/react/hooks/factory` returns the providers, `orgKeyAdmin` and the `actions`. Build `access` with `credentialAccess(scope, { authEnabled, orgKeyAdmin })`. Render `ProviderList.Skeleton` while the providers load and `ProviderList.Error` (with `onRetry`) when they fail. `credentialScope` and `auth` are gone.
- `gatewayIncluded` is gone. Leave Mastra Gateway out of `providers` and pass `<IncludedGatewayRow />` in the new `includedRows` slot instead. Mastra Gateway's credits warning and billing line are now slots too: `gatewayNotice` (e.g. `<MastraGatewayCreditsNotice credits={credits} />`) and `gatewayBilling` (e.g. `<MastraGatewayBilling credits={credits} />`). Without them the list shows neither the warning nor the balance.
- `useCredentialAccess` is replaced by `credentialAccess`, a plain function. `ProviderAuthState` is gone, and `CredentialAccess` has no `actionsDisabled` (use `readOnly`).
- `ProviderListWithCustomEndpoints` takes `customProviders` and `customProviderActions`, as well as everything `ProviderList` takes. `useProviderListWithCustomEndpoints()` returns all of them.
- `ConnectedProviderRow`, `AddProviderDrawer`, `CustomProviderRow`, `CustomProviderDialog` and `CustomProviderForm` take an `actions` object. `AddApiKeyDialog` takes `onSave` and `orgKeyAdmin`. `CustomProviderForm` reports `onSavingChange(saving)`, so a dialog holding it can refuse to close mid-save. `MastraGatewayCreditsNotice` takes `credits`. `MastraGatewayBilling` takes an optional `credits`.

```tsx
// Before
<ProviderList
  credentialScope="user"
  auth={{ authEnabled: true, pending: false }}
  gatewayIncluded
  customEndpoints={customEndpoints}
/>;

// After
import { useProviderList } from '@mastra/react/hooks/factory';
import { IncludedGatewayRow, ProviderList, credentialAccess } from '@mastra/playground-ui/domains/factory';

const list = useProviderList();

if (list.isPending) return <ProviderList.Skeleton />;
if (!list.data) return <ProviderList.Error error={list.error} onRetry={list.retry} />;

<ProviderList
  providers={list.data.providers.filter(provider => !provider.connectWithMastraAccount)}
  access={credentialAccess('user', { authEnabled: true, orgKeyAdmin: list.data.orgKeyAdmin })}
  actions={list.actions}
  includedRows={<IncludedGatewayRow />}
  customEndpoints={customEndpoints}
/>;
```

**Model packs and routing**

- `ModelPackList` no longer takes `saving` or `error`. It shows its own saving state while `onSave` runs, and the message of the error `onSave` rejects with. To word a failure differently, reject with your own `Error`.
- `ModelRoutingView` takes the saved `scope` and `onChangeScope(scope) => Promise`, plus a `confirmChange` slot to ask before saving. `loading`, `pending`, `error`, `onPickScope`, `providersSkeleton` and `children` are gone. Render `ModelRoutingView.Skeleton` (with a `providers` slot) while the routing loads, and `ModelRoutingView.Error` when it failed. `ModelRoutingSwitch` no longer takes `pending`.
- In the settings host, `models.routing` is now a `ReactNode` slot instead of the view's props object: wrap what you passed in `<ModelRoutingView scope="user" personal={…} factory={…} />`.

```tsx
// Before
<FactorySettingsModels routing={{ personal, factory }} voice={voice} />;

// After
<FactorySettingsModels
  routing={<ModelRoutingView scope="user" personal={personal} factory={factory} />}
  voice={voice}
/>;
```

```tsx
// Before
<ModelPackList
  packSet={packSet}
  models={models}
  readOnly={false}
  saving={save.isPending}
  error={save.error?.message}
  onSave={next => save.mutateAsync(next)}
/>;

// After
<ModelPackList packSet={packSet} models={models} readOnly={false} onSave={save.mutateAsync} />;
```

**Data hooks (`@mastra/react`)**

- New `queryOptions` factories: `customProvidersQueryOptions(web)` and `mastraGatewayCreditsQueryOptions(web)`, beside `providersQueryOptions(web)`. These reads no longer pass the query's abort signal, so a route loader's prefetch is never cancelled under the page that reuses it.
- `prefetchProviderSettings(queryClient, web)` prefetches the providers and the custom endpoints together.
- `useProviderList()` and `useProviderListWithCustomEndpoints()` return what a provider list shows and does: `isPending`, `error`, `retry` (reads again what failed), `data` (`providers`, `orgKeyAdmin`, and `customProviders` for the second) and the write `actions`.
- `useProviderCredentialActions()` and `useCustomProviderActions()` return the writes as promise actions for the components above. Their types are exported as `ProviderCredentialActions` and `CustomProviderActions`, and the list hooks' as `ProviderListState` and `ProviderListWithCustomEndpointsState`.
- `useCustomProviderSavePending` is removed. Track a custom endpoint save with `CustomProviderForm`'s `onSavingChange`.
