---
'@mastra/connect': minor
---

Added 15 Workday REST tools for reading workers, organizations, job requisitions, compensation, and absence data, running WQL queries, and submitting time-off requests. Connect using the `workday` provider, backed by Nango's `workday-oauth` integration. A Workday administrator must register an API client in the tenant before users can authorize access. Existing `workday-cc` connections also resolve through the `workday` toolset.

Set `tenant` in the connection configuration; connection metadata is the fallback. OAuth connections also require the tenant's authorization and token domains. This does not provision an API client or share credentials between customer organizations.

Pass this tool resolver to an agent. Approval is required here because submitting time off starts a real Workday business process.

```typescript
import { tools } from '@mastra/connect';

const workdayTools = tools({ providers: ['workday'], requireApproval: true });
```
