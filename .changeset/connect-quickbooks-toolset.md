---
'@mastra/connect': minor
---

Added a QuickBooks provider toolset with 47 tools for managing customers, vendors, items, invoices, estimates, bills, payments, credit memos, deposits, journal entries, and purchase orders, and for querying company data. Connections without a QuickBooks company (realm) id are refused before any request is sent.

```typescript
import { tools } from '@mastra/connect';

const quickbooksTools = tools({ providers: ['quickbooks'], requireApproval: true });
```
