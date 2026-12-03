---
'@mastra/temporal': patch
---

Child workflows that finish successfully with `null` or `undefined` now forward that exact value to the next parent step and record it as the child step's `output`, instead of leaking the child's run envelope (`status`, `input`, `result`, `state`, `steps`).

The child-result unwrap still runs exactly once. A defined or explicit `null` result is read from the `result` property as before, and a successful generated envelope is recognized by its `status` and `steps` fields when serialization dropped an undefined `result`, so the parent receives the original `undefined` output. `false`, `0`, `''`, object output, and a child output that itself has a `result` property are unchanged. The runtime is copied into the generated workflow bundle, so rebuild your workflows and restart Temporal Workers to pick up the corrected runtime asset.

Fixes #31831.
