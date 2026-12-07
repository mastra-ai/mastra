---
'@mastra/playground-ui': patch
---

Show interrupted Factory runs on board cards and let users retry the affected working phase. Custom board hosts can pass their item-ID-to-phase map through `data.interruptedPhases`:

```tsx
<BoardContent {...boardProps} data={{ ...boardProps.data, interruptedPhases }} />
```
