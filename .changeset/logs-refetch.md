---
'@mastra/react': patch
---

Added `refetch` and `isRefetching` to `useLogs`, so a logs page can offer Retry after its list fails to load.

```tsx
const logs = useLogs();

if (logs.isError) {
  return (
    <Button onClick={() => void logs.refetch()} disabled={logs.isRefetching}>
      Retry
    </Button>
  );
}
```
