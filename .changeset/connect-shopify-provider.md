---
'@mastra/connect': minor
---

Added a Shopify provider with 156 tools. Agents can manage products, variants, inventory, media, and collections, customers and segments, draft orders, orders, fulfillments, refunds, and returns, discounts and gift cards, metafields, metaobjects, files, URL redirects, webhooks, markets, and companies through Mastra Connect.

```typescript
import { tools } from '@mastra/connect';

const shopifyTools = tools({ providers: ['shopify'], requireApproval: true });
```
