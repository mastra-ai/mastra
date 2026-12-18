---
'@mastra/factory': major
---

Changed Factory intake to process provider observations asynchronously through two durable workflows. Acknowledgment now means acceptance, not completed dispatch. Use shared storage with guarded workflow deletion and update worker allowlists before upgrading. Keep non-intake workers in your existing list.

```sh
# Before: GitHub reconciliation worker
MASTRA_WORKERS=github-pull-request-reconcile,orchestration
# After: GitHub discovery and intake
MASTRA_WORKERS=factory-discovery-github,factory-intake,orchestration,scheduler
```

Custom intake adapters must await durable acceptance instead of applying rules in the producer. Drain pending work before rollback.
