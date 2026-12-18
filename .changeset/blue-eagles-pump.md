---
'@mastra/factory': minor
---

Changed Factory intake to process provider observations asynchronously through two durable workflows. Acknowledgment now means acceptance, not completed dispatch. Use PostgreSQL or libSQL for workflow storage. Without guarded deletion, Factory fails to start with `Factory intake requires guarded workflow deletion`. Update worker allowlists before upgrading. Keep non-intake workers in your existing list.

| Removed worker | Replacement workers |
| --- | --- |
| `github-pull-request-reconcile` | `factory-discovery-github`, `factory-intake` |
| `gitlab-issue-reconcile` | `factory-discovery-gitlab`, `factory-intake` |
| `linear-issue-reconcile` | `factory-discovery-linear`, `factory-intake` |
| `jira-issue-reconcile` | `factory-discovery-jira`, `factory-intake` |
| `incidentio-issue-reconcile` | `factory-discovery-incidentio`, `factory-intake` |
| `vanta-issue-reconcile` | `factory-discovery-vanta`, `factory-intake` |

```sh
# Before: GitHub reconciliation worker
MASTRA_WORKERS=github-pull-request-reconcile,orchestration
# After: GitHub discovery and intake
MASTRA_WORKERS=factory-discovery-github,factory-intake,orchestration,scheduler
```

Drain pending work before rollback. See “Upgrade or roll back intake” in the Factory deployment guide.
