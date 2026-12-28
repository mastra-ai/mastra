---
"@mastra/memory": patch
---

Keep agent replies running under Observational Memory's `failurePolicy: 'continue'` when a memory model times out, throws a custom error, or returns unusable output. User cancellation and storage errors still stop the turn.
