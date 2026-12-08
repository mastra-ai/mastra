---
'@mastra/factory': minor
---

Factory boards no longer infer roles (triage, build, self-review, pull request review). Every board behaviour now comes from the phases themselves: their runner context, outcomes, granted `tools`, next phases and terminal order. Custom boards get triage, work acceptance, Work-page starters and the pull request loop without matching Work's phase keys.

**Breaking:** the board catalog (`GET /web/factory/projects/:projectId/boards`) no longer sends `flow`. Read each phase's `kind`, `context`, `outcomes` and `tools` instead.

Pull request feedback and merge notices go to the session that pushed to or opened the change request. Factory records its runner context on the card; review sessions never count.

The `factory-phase` signal drops `Board phases by part:`. Each `Outcomes:` arrow now names the target phase's key and kind, and a new `Opening change requests:` line says which phases open change requests:

```text
Outcomes: approve: Approve → PR review (pr-review, working, review context); request-changes: Request changes → Building (execute, working, work context)
Opening change requests: this phase opens them with source_control_create_change_request.
```
