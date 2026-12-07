---
'@mastra/playground-ui': minor
---

Added `GatewayCreditsProvider`, `GatewayCreditsNotice`, `AddGatewayCreditsAction` and `GatewayCreditsRunError` to `@mastra/playground-ui/domains/llm`: one Mastra Gateway out-of-credits notice and "Add credits" action for every host. A host passes the credits its server read from the gateway, with `addCreditsUrl` to link to a page or `onAddCredits` to open its own Add credits flow in place. `withGatewayCreditsNotice(providers, credits)` puts the same notice on the Mastra Gateway in a model picker's providers, and the Factory session's model picker now shows it.

**Migration** (a host that passed `SessionHost.slots.gatewayCreditsAction`)

The slot is removed, and `AddGatewayCreditsAction` now reads its credits from `GatewayCreditsProvider` instead of a `credits` prop. Wrap the session in the provider instead. Pass `addCreditsUrl` to link to a page, or `onAddCredits` to open your own Add credits flow in place.

```tsx
// Before
const host = { ...route, data, slots: { gatewayCreditsAction: <AddGatewayCreditsAction credits={credits} /> } };

// After
import { GatewayCreditsProvider } from '@mastra/playground-ui/domains/llm';

<SessionHostContext.Provider value={host}>
  <GatewayCreditsProvider credits={credits && { ...credits, onAddCredits: openAddCreditsDialog }}>
    {children}
  </GatewayCreditsProvider>
</SessionHostContext.Provider>;
```
