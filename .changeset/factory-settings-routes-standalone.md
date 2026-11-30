---
'@mastra/factory': minor
'@mastra/playground-ui': minor
---

Hosts that don't run Factory's full server can serve its settings pages.

- `userPreferencesRoutes({ auth, preferences })` stores each user's Factory preferences (such as notifications) per project, over the new `UserPreferencesStorage` domain.
- `ProviderRoutes` serves the provider list and API keys without the rest of `ConfigRoutes`, which now mounts it. A `ModelCatalog` with `gatewayServedByHost: true` lists no Mastra Gateway provider and doesn't fetch Gateway models, for hosts that show Gateway themselves.
- `factoryToolsRoutes({ auth, projects })` reads and saves the Connect connections whose tools every session in a Factory gets (`FactoryProject.connectConnectionIds`); only admins can change them.
- `@mastra/playground-ui`: `ToolsSection` takes an optional `selection` (`enabledIds`, `onToggle`) to show a switch per connection and a failed save.
