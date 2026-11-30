---
'@mastra/playground-ui': minor
---

`ThreadsCard.FilterMenu` filters by when a thread was last updated (any time, past 24 hours, 7 days or 30 days) through the new required `recency` and `onRecencyChange` props, and Clear filters resets it. `updatedWithin` tells whether a thread falls inside the picked window.

```tsx
const [recency, setRecency] = useState<ThreadRecencyFilter>('any');
const shown = threads.filter(thread => updatedWithin({ updatedAt: thread.updatedAt, recency }));

<ThreadsCard.FilterMenu {...filterProps} recency={recency} onRecencyChange={setRecency} />;
```
