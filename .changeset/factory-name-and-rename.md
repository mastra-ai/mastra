---
'@mastra/playground-ui': minor
'mastra': minor
---

Added Factory naming during onboarding and renaming in Factory settings:

- **`@mastra/playground-ui`**: `SettingsManagedFactory` now accepts an optional `rename` control (`{ onRename, pending, error? }`), rendered as a "Factory name" row under a "General" subsection in `ManageFactorySection`.
- **Factory UI**: Wired `useRenameFactoryMutation` (`PATCH /web/factory/projects/:id`) into Factory settings, and added a discreet editable "Factory name" field in onboarding's codebase step that defaults to the selected repository name without adding an extra step.
