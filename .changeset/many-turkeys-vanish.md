---
'@mastra/observability': patch
---

Fixed a TypeScript error when `sampling.type` is a string such as `'ratio'`, as shown in the docs. Both the string and the `SamplingStrategyType` enum now type-check. Fixes #32661.

```ts
new Observability({
  configs: {
    default: {
      serviceName: 'my-service',
      sampling: { type: 'ratio', probability: 0.1 },
    },
  },
});
```
