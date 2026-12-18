---
'@mastra/playground-ui': patch
---

Added an optional `href` to `PlatformManageLink`, so a Manage button can open a specific platform page, such as a connection's page in a project, instead of the platform's home.

```tsx
<PlatformManageLink
  provider="github"
  href="https://projects.mastra.ai/orgs/org_1/projects/proj_1/settings/connect/conn-github"
/>
```
