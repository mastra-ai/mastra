---
'@mastra/playground-ui': patch
---

- `LogView.List` no longer asks for a failed page again on its own while its end stays in view. It says "Couldn't load older logs" with a Retry button, and asks again from Retry or once that end scrolls out of view and back. A page fails when `onFetchNextPage`'s promise rejects, or resolves with `isError`, as React Query's `fetchNextPage` does.
- Metrics-only dashboard charts now explain a failure as the trace-backed ones do: an expired session shows your `sessionExpired` content, a missing permission or a refused query says so, and other failures offer Retry.
