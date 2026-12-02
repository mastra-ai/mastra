---
'@mastra/auth-studio': patch
---

Fixed scoped Studio API keys so deployments enforce their own project and explicit permissions instead of inheriting owner grants. Added a projectId option with environment and project-config fallbacks. Successful key verifications expire within 30 seconds and failed verifications retry after 5 seconds.

Configure the deployment's own project, alongside `MastraRBACStudio`, rather than accepting a project from request headers:

```typescript
new MastraAuthStudio({ projectId: process.env.MASTRA_PROJECT_ID });
```
