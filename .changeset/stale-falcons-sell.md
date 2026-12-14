---
'@mastra/connect': minor
---

Added 15 Workday tools for reading workers, organizations, job requisitions, compensation, and absence data, running WQL queries, and submitting time-off requests. Connect with OAuth 2.0 client credentials using the `workday-cc` provider, and set `tenant` in the connection metadata.

Pass this tool resolver to an agent. Approval is required here because submitting time off starts a real Workday business process.

```typescript
import { tools } from '@mastra/connect';

const workdayTools = tools({ providers: ['workday-cc'], requireApproval: true });
```
