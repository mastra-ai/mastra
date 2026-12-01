---
'@mastra/factory': minor
'@mastra/playground-ui': minor
---

Hosts that don't run Factory's full server can serve its settings pages.

```ts
const routes = [
  ...userPreferencesRoutes({ auth, preferences }),
  ...new ProviderRoutes({ auth, controller, modelCredentials }).routes(),
  ...factoryToolsRoutes({ auth, projects }),
];
```

Preferences are keyed by organization and user only. To keep them apart per project, supply a separate `preferences` store for each project.

- `userPreferencesRoutes({ auth, preferences })` stores each user's Factory preferences (such as notifications) per organization and user, over the new `UserPreferencesStorage` domain.
- `ProviderRoutes` serves the provider list, API keys and the Mastra Gateway connect without the rest of `ConfigRoutes`, which now mounts it. A `ModelCatalog` with `gatewayServedByHost: true` lists no Mastra Gateway provider and doesn't fetch Gateway models, for hosts that show Gateway themselves.
- `factoryToolsRoutes({ auth, projects })` reads and saves a Factory project's selected Connect connections (`FactoryProject.connectConnectionIds`); only admins can change them. Applying the selection to session runs is up to the host.
- `@mastra/playground-ui`: the host's `tools` settings slice (`FactorySettingsTools`) takes an optional `selection`, and `ToolsSection` then shows a switch per connection and a failed save:

```ts
const tools: FactorySettingsTools = {
  title: 'Tools',
  description: 'Connections Factory sessions can use.',
  connections,
  toolList,
  manageHref: '/connect',
  selection: {
    enabledIds: saved.connectConnectionIds,
    onToggle: (connectionId, enabled) => save(connectionId, enabled),
    errorMessage: saveError?.message,
  },
};
```
