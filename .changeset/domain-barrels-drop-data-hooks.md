---
'@mastra/playground-ui': minor
---

Removed the data hooks and requests that domain entries passed on from `@mastra/react`. Import them from `@mastra/react` instead:

- `@mastra/playground-ui/domains/memory`: `useMemoryStatus`, `useMemoryThreadMessages`, `useObservationalMemory` and their query keys, from `@mastra/react/hooks/memory`
- `@mastra/playground-ui/domains/workflows`: `useWorkflow`, `useWorkflows`, `useWorkflowRun`, `useWorkflowRuns`, `useWorkflowsRunCounts`, `useDeleteWorkflowRun`, `workflowRunQueryKey` and the run list helpers, from `@mastra/react/hooks/workflows`
- `@mastra/playground-ui/domains/workspace`: `useWorkspaceDirectory`, `useWorkspaceFileContent`, `useWorkspaceSearch`, from `@mastra/react/hooks/workspace`
- `@mastra/playground-ui/domains/auth/services/sso-login`: `makeSSOLoginRequest` and `SSOLoginResponse`, from `@mastra/react/hooks/auth`

Also removed `fetchAuditEvents` and `MAX_AUDIT_PAGE_SIZE` from `@mastra/playground-ui/domains/factory/card`. Load audit events with `useRecentAuditEvents` from `@mastra/react/hooks/factory`.

```ts
// Before
import { useWorkspaceDirectory } from '@mastra/playground-ui/domains/workspace';

// After
import { useWorkspaceDirectory } from '@mastra/react/hooks/workspace';
```
