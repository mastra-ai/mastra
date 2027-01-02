---
'@mastra/observability': minor
---

Added support for the cost a custom provider or gateway reports for a model call. Before, only OpenRouter and Vercel AI Gateway costs were used, and other providers got a price estimate or no cost.

Report the charge in USD as `cost` in the provider metadata under your provider's name:

```ts
createOpenAICompatible({
  name: 'my-provider',
  baseURL: 'https://api.myprovider.com/v1',
  includeUsage: true,
  metadataExtractor: {
    extractMetadata: async ({ parsedBody }) => {
      const cost = (parsedBody as { usage?: { cost?: number } }).usage?.cost;
      return cost === undefined ? undefined : { 'my-provider': { cost } };
    },
    // ...
  },
});
```
