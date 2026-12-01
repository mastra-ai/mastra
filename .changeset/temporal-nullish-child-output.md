---
'@mastra/temporal': patch
---

Child workflows that finish successfully with `null` or `undefined` now forward that exact value to the next parent step and record it as the child step's `output`, instead of leaking the child's run envelope (`status`, `input`, `result`, `state`, `steps`).

The child-result unwrap checks for a `result` property on a non-null object and unwraps once, so `false`, `0`, `''`, object output, and a child output that itself has a `result` property are unchanged. The runtime is copied into the generated workflow bundle, so rebuild your workflows and restart Temporal Workers to pick up the corrected runtime asset.

Fixes #31831.
