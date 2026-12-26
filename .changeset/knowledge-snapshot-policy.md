---
'@mastra/core': patch
---

Resolve typed-page visibility and roles from a prepared storage snapshot. Remote stores can supply a versioned page policy for scoped reads without sending schema bindings to the client. Runs using that remote projection refuse writes until the service can check them atomically.
