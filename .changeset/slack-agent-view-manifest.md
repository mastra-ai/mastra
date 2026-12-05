---
'@mastra/slack': minor
---

Add opt-in `agentView` support to `SlackProvider` and `buildManifest` (defaults to `false`, keeping `assistant_view` as the default).

- `SlackProvider({ agentView: true })` generates manifests with `features.agent_view`, forwards `agentView: true` to `createSlackAdapter`, and updates existing managed apps on startup.
- Drift updates in `SlackProvider` now export the live manifest via `SlackManifestClient.exportManifest()` and overlay only provider-managed fields, preserving connect-time customizations (custom App Home settings, `suggested_prompts`, and extra scopes/events). Bot scopes and events are merged as a union and are never automatically removed on drift updates.
- Add `features.agent_view` to `SlackAppManifest` alongside `features.assistant_view`.
- Keep local installations when manifest export or update fails with `no_permission` (only remove stale installations on `app_not_found` or `invalid_app_id`).
