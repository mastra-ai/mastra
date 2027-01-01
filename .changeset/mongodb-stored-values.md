---
'@mastra/mongodb': patch
---

Fixed workflow data that MongoDB changed or lost when it was saved:

- Step results, state and request context that contain text starting with `$`, such as `"$5.00"`, are now stored as they are.
- A failed step or run keeps its error message.
- Saving a run without a resource ID keeps the stored one.
