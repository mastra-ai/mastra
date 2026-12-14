---
'@mastra/connect': minor
---

Added a Salesforce provider with 28 tools for querying records, managing records and collections, sending composite requests, and reading organization metadata.

```typescript
import { tools } from '@mastra/connect';

const salesforceTools = tools({ providers: ['salesforce'], requireApproval: true });
```
