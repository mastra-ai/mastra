---
'@mastra/playground-ui': minor
---

The Factory board editor now lets an admin pick the model pack a working phase runs on. The phase's panel has a Model pack select under the agent: the default pack first, then each pack the project's runs share. Picking a pack stores it in `runner.modelPackId` with the next board save, and picking the default stores none. A phase on a deleted pack keeps it in the select, marked "Not found", until the admin picks another. Where the project shares no packs, the row says "No shared packs" and links to the model settings. A server that serves no phase packs gets no row. Members who can't edit the board see the phase's pack in a disabled select.

`PhaseSettingsPanel` takes the packs in a new optional `modelPacks` prop. `BoardSettingsHost` takes an optional `modelPacksHref` for the link:

```tsx
const host: BoardSettingsHost = {
  ...settingsHost,
  modelPacksHref: () => `/factories/${factoryId}/settings/models#factory-defaults`,
};
```
